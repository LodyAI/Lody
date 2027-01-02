import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { createAuthClient } from 'better-auth/client'
import { parseSetCookieHeader } from 'better-auth/cookies'
import Conf from 'conf'
import ts from 'typescript'
import * as hostControlMod from './app-server-host-control.ts'
import { createHostRequestHandlers } from './app-server-host-handlers.ts'

const { AppServerHostControl } = hostControlMod
const require = createRequire(import.meta.url)

function transpileIntoRealm(source, deps, extraGlobals = {}) {
  const exports = {}
  runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText,
    {
      exports,
      __dirname: '/app/out/main/services',
      process,
      Buffer,
      URL,
      AbortController,
      AbortSignal,
      DOMException,
      console,
      setTimeout: (...args) => globalThis.setTimeout(...args),
      clearTimeout: (id) => globalThis.clearTimeout(id),
      setInterval: (...args) => globalThis.setInterval(...args),
      clearInterval: (id) => globalThis.clearInterval(id),
      require: (id) => (Object.hasOwn(deps, id) ? deps[id] : require(id)),
      ...extraGlobals
    }
  )
  return exports
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve()
  }
}

async function advanceFakeTimers(t, totalMs, stepMs = 5, roundsPerStep = 40) {
  await flushMicrotasks(roundsPerStep)
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    t.mock.timers.tick(stepMs)
    await flushMicrotasks(roundsPerStep)
  }
}

function createElectronMock() {
  return {
    app: Object.assign(new EventEmitter(), { isReady: () => true }),
    net: {},
    ipcMain: new EventEmitter(),
    MessageChannelMain: class {},
    utilityProcess: { fork() {} }
  }
}

async function loadRuntimeModules(options = {}) {
  const [discoverySource, runtimeSource, mgrSource] = await Promise.all([
    readFile(new URL('./app-server-discovery.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-runtime.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-bridge-manager.ts', import.meta.url), 'utf8')
  ])
  const [wire, sharedDiscovery, sharedPipe] = await Promise.all([
    import('@lody/shared/app-server-wire'),
    import('@lody/shared/node/app-server-discovery'),
    import('@lody/shared/node/app-server-pipe')
  ])
  const electronMock = createElectronMock()
  const mgrExports = transpileIntoRealm(
    mgrSource.replaceAll(
      'import.meta.url',
      "'file:///app/src/main/services/app-server-bridge-manager.ts'"
    ),
    {
      electron: electronMock,
      '@lody/shared/node/process': { nodeProcessLive: { kill() {} } },
      '../desktop-log': {
        getDesktopLog: () => ({ debug() {}, info() {}, warn() {}, error() {}, flushSync() {} })
      },
      '../desktop-log-core': { redactDesktopLogText: (s) => s },
      '../ipc/product-renderer-url': await import('../ipc/product-renderer-url.ts'),
      '../window-state': { productWindows: new Set() },
      '@lody/shared/app-server-wire': wire
    }
  )
  const discoveryExports = transpileIntoRealm(discoverySource, {
    '@lody/shared/app-server-wire': wire,
    '@lody/shared/node/app-server-discovery': sharedDiscovery,
    '../platform': { mainPlatformKind: 'cloud' }
  })
  const runtimeExports = transpileIntoRealm(
    runtimeSource,
    {
      electron: electronMock,
      './app-server-host-handlers': await import('./app-server-host-handlers.ts'),
      '@lody/shared/node/app-server-pipe': sharedPipe,
      '@lody/shared/node/process': {
        nodeProcessLive: { kill() {} },
        runCommandTextLegacy:
          options.runCommandTextLegacy ??
          (async () => {
            throw new Error('unexpected version probe')
          }),
        startProcessLegacy:
          options.startProcessLegacy ??
          (() => {
            throw new Error('unexpected spawn')
          })
      },
      '@lody/shared/app-server-wire': wire,
      '../app-server-cutover-switch': {
        initAppServerCutoverSwitch: () => ({
          enabled: false,
          source: 'default'
        }),
        localWorkspacesAvailable: options.localWorkspacesAvailable ?? (() => false)
      },
      '../platform': {
        desktopInstallationProfile: { releaseChannel: 'nightly' },
        isLocalPlatform: () => false,
        readLocalPlatformSnapshot: async () => null
      },
      '../power-state-broadcast': {
        subscribePowerLifecycle: options.subscribePowerLifecycle ?? (() => () => {})
      },
      './next-runtime-lifecycle': await import('./next-runtime-lifecycle.ts'),
      '../window-state': { productWindows: options.productWindows ?? new Set() },
      './app-server-binary': await import('./app-server-binary.ts'),
      './app-server-bridge-manager': mgrExports,
      './app-server-discovery': discoveryExports,
      './app-server-host-control': hostControlMod,
      './next-pairing-input': await import('./next-pairing-input.ts'),
      './next-personal-pairing': await import('./next-personal-pairing.ts'),
      './native-encrypted-workspaces': {
        onNativeBridgeEpochEvent: () => () => {}
      },
      '../../shared/rust-e2ee-incompatibility':
        await import('../../shared/rust-e2ee-incompatibility.ts')
    },
    {
      __LODY_NEXT_BUILD__: options.nextBuild === true,
      __LODY_NEXT_CLOUD_BUILD__: options.nextCloudBuild === true
    }
  )

  return {
    discovery: discoveryExports,
    runtime: runtimeExports,
    mgr: mgrExports,
    sharedPipe,
    electronMock
  }
}

async function createRuntimeHarness(t, options = {}) {
  if (options.fakeTimers) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    t.after(() => t.mock.timers.reset())
  }

  const exitHandlers = []
  let spawnCount = 0
  let hostCount = 0
  const recoveryEvents = []
  const recoveryStateChanges = []
  const resolvedConfigs = []
  const fenceUpdates = []
  const spawnedBasePid = options.spawnedBasePid ?? 8000
  const startProcessLegacy =
    options.startProcessLegacy ??
    (() => {
      spawnCount += 1
      const pid = spawnedBasePid + spawnCount
      return {
        child: {
          pid,
          stdin: { on() {}, end() {} },
          once(ev, fn) {
            if (ev === 'exit') exitHandlers.push(fn)
          }
        },
        terminate: async () => {}
      }
    })

  const mods = await loadRuntimeModules({
    ...options.loaderOptions,
    ...(options.useDefaultSpawn ? { startProcessLegacy } : {})
  })

  let capturedMgrOptions = null
  const bridge = {
    isReady: true,
    reconfigureCalls: 0,
    reissueCalls: 0,
    resolvedConfigs,
    fenceUpdates,
    triggerRestarted: () => capturedMgrOptions?.onBridgeRestarted?.(),
    triggerRecoveryRequired: (ev) => capturedMgrOptions?.onRecoveryRequired?.(ev),
    triggerReady: (info) => capturedMgrOptions?.onReady?.(info)
  }

  const hosts = []
  const rt = new mods.runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    createHostControl: (hostOpts) => {
      hostCount += 1
      const id = hostCount
      const host = options.createHostControl
        ? options.createHostControl(hostOpts, id)
        : {
            isConnected: true,
            ...(hostOpts.desktopNextManaged
              ? {
                  isNextHostNegotiated: true,
                  serverInstanceId: `srv-${id}`,
                  connectionEpoch: id,
                  request: async () => {
                    throw new Error('unexpected lifecycle control')
                  }
                }
              : {}),
            connect: async () => ({
              serverInstanceId: `srv-${id}`,
              connectionEpoch: id,
              assignedConnectionId: `c-${id}`,
              serverVersion: '0.121.0'
            }),
            agentSubsystem: {
              status: async () => ({
                running: true,
                state: 'running',
                connectionEpoch: id,
                pid: spawnedBasePid + id
              }),
              setEnabled: async () => ({
                running: true,
                state: 'running',
                connectionEpoch: id,
                pid: spawnedBasePid + id,
                cloudSyncActive: true
              })
            },
            mintUiToken: async () => ({ uiToken: `fresh-ui-token-${id}` }),
            close: () => {}
          }
      hosts.push({ id, opts: hostOpts, host })
      return host
    },
    createBridgeManager: (mgrOpts) => {
      capturedMgrOptions = mgrOpts
      if (options.createBridgeManager) {
        return options.createBridgeManager(mgrOpts, bridge)
      }
      return {
        get isReady() {
          return bridge.isReady
        },
        start: async () => {
          resolvedConfigs.push(await mgrOpts.resolveConfig())
        },
        reconfigure: async () => {
          bridge.reconfigureCalls += 1
          resolvedConfigs.push(await mgrOpts.resolveConfig())
          mgrOpts.onBridgeRestarted?.()
        },
        updateAccessFence: (accountEpoch, workspaceEpoch, reason, workspaceId) => {
          fenceUpdates.push({ accountEpoch, workspaceEpoch, reason, workspaceId })
        },
        reissueActiveWindowPorts: async () => {
          bridge.reissueCalls += 1
          return 1
        },
        shutdown: async () => {}
      }
    },
    registerPortBroker: () => () => {},
    onRecoveryRequired: (ev) => recoveryEvents.push(ev),
    onRecoveryStateChanged: (ev) => recoveryStateChanges.push(ev),
    ...options.runtimeOptions
  })

  if (options.autoShutdown !== false) {
    t.after(() => rt.shutdown('test_done'))
  }

  return {
    ...mods,
    rt,
    bridge,
    hosts,
    exitHandlers,
    recoveryEvents,
    recoveryStateChanges,
    resolvedConfigs,
    fenceUpdates,
    getSpawnCount: () => spawnCount,
    getHostCount: () => hostCount
  }
}

void test('the packaged app finds lody-app-server where the packager unpacks it, beside the bundled lody', async () => {
  const { resolveBundledAppServerBinary } = await import('./app-server-binary.ts')
  const resourcesPath = mkdtempSync(join(tmpdir(), 'lody-app-server-packaged-'))
  // Every assertion names its platform: the host running the suite decides nothing.
  const posix = { env: {}, resourcesPath, platform: 'linux' }
  try {
    const unpackedCli = join(resourcesPath, 'app.asar.unpacked', 'resources', 'cli')
    mkdirSync(unpackedCli, { recursive: true })
    writeFileSync(join(unpackedCli, 'lody'), 'bundled lody')
    assert.equal(resolveBundledAppServerBinary(posix), null)

    const binary = join(unpackedCli, 'lody-app-server')
    writeFileSync(binary, 'bundled app-server', { mode: 0o755 })
    assert.equal(resolveBundledAppServerBinary(posix), binary)
    assert.equal(resolveBundledAppServerBinary({ ...posix, platform: 'darwin' }), binary)

    // An explicit override still wins over the packaged copy.
    const override = join(resourcesPath, 'dev-app-server')
    writeFileSync(override, 'dev build', { mode: 0o755 })
    assert.equal(
      resolveBundledAppServerBinary({ ...posix, env: { LODY_APP_SERVER_BIN: override } }),
      override
    )
    // An override that does not exist is ignored rather than trusted.
    assert.equal(
      resolveBundledAppServerBinary({
        ...posix,
        env: { LODY_APP_SERVER_BIN: join(resourcesPath, 'missing') }
      }),
      binary
    )
  } finally {
    rmSync(resourcesPath, { recursive: true, force: true })
  }
})

void test('on Windows the packaged app looks for lody-app-server.exe in the same unpacked directory', async () => {
  const { resolveBundledAppServerBinary } = await import('./app-server-binary.ts')
  const resourcesPath = mkdtempSync(join(tmpdir(), 'lody-app-server-packaged-win-'))
  const windows = { env: {}, resourcesPath, platform: 'win32' }
  try {
    const unpackedCli = join(resourcesPath, 'app.asar.unpacked', 'resources', 'cli')
    mkdirSync(unpackedCli, { recursive: true })
    // The POSIX name is not mistaken for a Windows binary.
    writeFileSync(join(unpackedCli, 'lody-app-server'), 'posix build')
    assert.equal(resolveBundledAppServerBinary(windows), null)

    const exe = join(unpackedCli, 'lody-app-server.exe')
    writeFileSync(exe, 'windows build')
    assert.equal(resolveBundledAppServerBinary(windows), exe)
  } finally {
    rmSync(resourcesPath, { recursive: true, force: true })
  }
})

void test('discoverAppServerForDesktop validates permissions, rejects secrets in metadata, and forbids TCP/127.0.0.1/WS', async () => {
  const { discovery } = await loadRuntimeModules()
  const dir = mkdtempSync(join(tmpdir(), 'lody-app-server-disc-'))
  const runDir = join(dir, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  const metaPath = join(runDir, 'app-server.json')

  try {
    assert.equal(discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} }).status, 'absent')

    writeFileSync(
      metaPath,
      JSON.stringify({
        pid: 1234,
        endpoint: 'unix:///tmp/lody-test.sock',
        protocolVersion: 1,
        version: '0.1.0',
        transport: 'raw-pipe-v1'
      }),
      { mode: 0o600 }
    )
    const secretPath = join(runDir, 'app-server.host-secret')
    writeFileSync(secretPath, 'host-secret-xyz\n', { mode: 0o600 })

    const ready = discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} })
    assert.equal(ready.status, 'ready')
    assert.equal(ready.ipcPath, '/tmp/lody-test.sock')
    assert.equal(ready.hostSecret, 'host-secret-xyz')

    writeFileSync(
      metaPath,
      JSON.stringify({
        pid: 1234,
        endpoint: 'unix:///tmp/lody-test.sock',
        protocolVersion: 1,
        version: '0.1.0',
        transport: 'raw-pipe-v1',
        hostSecret: 'leaked'
      }),
      { mode: 0o600 }
    )
    assert.equal(
      discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} }).reason,
      'forbidden_credential_in_metadata'
    )

    for (const badEndpoint of [
      'ws://127.0.0.1:8080',
      'http://127.0.0.1:9000',
      'tcp://localhost:5000'
    ]) {
      assert.equal(
        discovery.discoverAppServerForDesktop({
          dataDir: dir,
          env: { LODY_APP_SERVER_ENDPOINT: badEndpoint }
        }).reason,
        'invalid_endpoint'
      )
    }

    if (process.platform !== 'win32') {
      writeFileSync(
        metaPath,
        JSON.stringify({
          pid: 1234,
          endpoint: 'unix:///tmp/lody-test.sock',
          protocolVersion: 1,
          version: '0.1.0',
          transport: 'raw-pipe-v1'
        }),
        { mode: 0o644 }
      )
      chmodSync(metaPath, 0o644)
      assert.equal(
        discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} }).reason,
        'insecure_file_permissions'
      )

      const target = join(runDir, 'real.json')
      writeFileSync(target, '{}', { mode: 0o600 })
      rmSync(metaPath)
      symlinkSync(target, metaPath)
      assert.equal(
        discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} }).reason,
        'insecure_non_regular_file'
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('AppServerRuntime is a zero-cost no-op when cutover switch is disabled (default Stable)', async () => {
  const { runtime } = await loadRuntimeModules()
  let discoverCalls = 0
  let bridgeCreated = 0
  let hostCreated = 0
  let brokerRegistered = 0

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: false,
      source: 'default'
    }),
    discoverEndpoint: () => {
      discoverCalls += 1
      return { status: 'absent', dataDir: '/tmp/d', metadataPath: '/tmp/d/run/app-server.json' }
    },
    createBridgeManager: () => {
      bridgeCreated += 1
      throw new Error('should not spawn')
    },
    createHostControl: () => {
      hostCreated += 1
      throw new Error('should not connect')
    },
    registerPortBroker: () => {
      brokerRegistered += 1
      return () => {}
    }
  })

  assert.equal(await rt.start(), false)
  assert.equal(discoverCalls, 0)
  assert.equal(bridgeCreated, 0)
  assert.equal(hostCreated, 0)
  assert.equal(brokerRegistered, 0)
  assert.equal(rt.isActive, false)
  assert.equal(rt.isHostControlActive, false)
  assert.equal(await rt.setAgentSubsystemEnabled(true), null)
  await rt.createShutdownResource().close()
})

function nextOwnedServer(dataDir) {
  const pid = 9110
  const socket = join(dataDir, 'owned.sock')
  return {
    discoverEndpoint: () => ({ status: 'absent', dataDir }),
    spawnAppServer: async () => ({ hostSecret: 'synthetic', pid, stop: async () => {} }),
    waitForServerReady: async () => ({
      status: 'ready',
      source: 'metadata',
      dataDir,
      endpoint: 'unix://' + socket,
      ipcPath: socket,
      metadata: { pid, version: '0.121.0' }
    })
  }
}

void test('Next Cloud retires the previous daemon before browser login and pins explicit sign-out', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'next-login-owner-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const session = (id) => ({ session: { token: 'synthetic-' + id }, user: { id } })
  let cookie = 'synthetic-a'
  let browserState
  let pendingRead
  let writer = 'a'
  const exchange = Promise.withResolvers()
  const stale = Promise.withResolvers()
  const source = await readFile(new URL('./auth-service.ts', import.meta.url), 'utf8')
  const { AuthService } = transpileIntoRealm(
    source.replaceAll('import.meta.env', '({})'),
    {
      electron: {
        app: { isPackaged: false },
        safeStorage: { isEncryptionAvailable: () => true },
        shell: {
          openExternal: async (url) => {
            assert.equal(writer, null)
            browserState = new URL(url).searchParams.get('state')
          }
        }
      },
      '../auth': {
        offlineAuthIdentity: { read: () => null, remember() {}, clear() {} },
        authClient: {
          getCookie: () => (cookie ? 'better-auth.session_token=' + cookie : ''),
          getSession: async () => pendingRead ?? { data: session(cookie.at(-1)) },
          $fetch: async () => {
            await exchange.promise
            cookie = 'synthetic-b'
            return session('b')
          },
          signOut: async () => {
            cookie = null
          }
        }
      },
      '../posthog-error-reporting': {},
      './desktop-login': await import('./desktop-login.ts'),
      '../platform': {
        desktopInstallationProfile: { releaseChannel: 'stable' },
        isLocalPlatform: () => false
      },
      '../app-server-cutover-switch': { localWorkspacesAvailable: () => true },
      '@lody/shared/electron-ipc': await import('@lody/shared/electron-ipc')
    },
    { URLSearchParams, console: { ...console, warn() {} } }
  )
  const auth = new AuthService()
  t.after(() => auth.login.cancel())
  await auth.getSession()
  const firstRevision = auth.login.getState().revision
  const revoked = []
  const origin = 'https://auth.lody.example'
  const h = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true, nextCloudBuild: true },
    runtimeOptions: {
      ...nextOwnedServer(dataDir),
      authService: auth,
      authSiteOrigin: origin,
      isLocalPlatform: () => false,
      getLocalAgentAutoStartEnabled: () => false,
      fetchFn: async (url, options) => {
        const id = options.headers.Authorization.at(-1)
        if (url.endsWith('/revoke')) {
          revoked.push([id, JSON.parse(options.body).keyId])
          return Response.json({})
        }
        return Response.json({ apiKey: 'lody_cli_synthetic_' + id, apiKeyId: 'key-' + id })
      }
    }
  })
  assert.equal(await h.rt.start(), true)
  const { host, opts } = h.hosts[0]
  const request = (credentialKind = 'session') =>
    opts.requestHandlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: origin,
      credentialKind
    })
  const retire = () => h.rt.retireNextCloudAccount()
  host.startDaemon = async ({ accountId }) => {
    writer = accountId
  }
  host.agentSubsystem.setEnabled = async () => ({ stopped: true })
  host.stopDaemon = async () => ({ stopped: false })
  await assert.rejects(auth.startLogin(retire), /account_retirement_unconfirmed/)
  assert.equal(browserState, undefined)
  assert.equal((await request('cli_api_key')).userId, 'a')

  const stop = Promise.withResolvers()
  host.stopDaemon = async () => {
    await stop.promise
    writer = null
    return { stopped: true }
  }
  pendingRead = stale.promise
  const oldSession = auth.getBootstrapSession()
  const starting = auth.startLogin(retire)
  assert.equal(auth.getCachedSessionIdentity().userId, null)
  assert.equal(h.bridge.fenceUpdates.at(-1).reason, 'account_retiring')
  assert.equal(browserState, undefined)
  assert.equal((await request()).token, undefined)
  stop.resolve()
  await starting
  assert.ok(browserState)
  assert.equal(auth.login.getState().phase, 'waiting')
  await h.rt.ensureWorkspaceClientStarted('a')
  assert.equal(writer, null)
  assert.equal((await request('cli_api_key')).token, undefined)
  const callback = () =>
    Buffer.from(
      JSON.stringify({
        state: browserState,
        identifier: 'synthetic-code'
      })
    ).toString('base64url')
  const cancelled = callback()
  const firstWait = auth.login.getState().revision
  assert.throws(() => auth.cancelNextLogin(firstWait - 1), /login_changed/)
  auth.cancelNextLogin(firstWait)
  assert.equal(auth.login.getState().phase, 'idle')
  assert.equal(writer, null)
  assert.equal((await request()).token, undefined)
  await auth.startLogin(retire)
  await auth.login.complete(cancelled)
  assert.equal(auth.login.getState().phase, 'waiting')
  assert.throws(() => auth.cancelNextLogin(firstWait), /login_changed/)
  const secondWait = auth.login.getState().revision
  const complete = auth.login.complete(callback())
  assert.equal(auth.login.getState().phase, 'exchanging')
  assert.throws(() => auth.cancelNextLogin(secondWait), /login_changed/)
  assert.equal(auth.getCachedSessionIdentity().userId, null)
  await assert.rejects(auth.withNextSignOut(firstRevision, assert.fail))
  pendingRead = null
  exchange.resolve()
  await complete
  stale.resolve({ data: session('a') })
  assert.equal(await oldSession, null)
  await h.rt.ensureWorkspaceClientStarted()
  assert.equal(writer, 'b')
  assert.equal(auth.getCachedSessionIdentity().userId, 'b')
  assert.equal((await request('cli_api_key')).userId, 'b')
  assert.deepEqual(revoked, [])
  await assert.rejects(auth.withNextSignOut(firstRevision, assert.fail), /account_changed/)

  await auth.withNextSignOut(auth.login.getState().revision, async (owner) => {
    await assert.rejects(auth.startLogin(retire), /account_transition_pending/)
    await retire()
    await h.rt.prepareSignOut(owner)
    await auth.signOut()
  })
  assert.equal(writer, null)
  assert.equal(cookie, null)
  assert.deepEqual(revoked, [['b', 'key-b']])

  // A valid callback may still arrive after a different process took ownership.
  await auth.startLogin(retire)
  opts.onPreempted({ reason: 'new_owner' })
  await auth.login.complete(callback())
  assert.equal(auth.login.getState().phase, 'authenticated')
  assert.equal(h.rt.isHostControlActive, false)
  await h.rt.onAuthenticated({
    getCliAutoStartEnabled: () => true,
    async restartAutoStart() {
      writer = 'standalone'
    }
  })
  assert.equal(writer, null)
})

void test('Next native project picks are tied to a single desktop host and live window connection', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'next-picker-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const sender = { id: 1, isDestroyed: () => false }
  let connectionId = 'pipe-1'
  const { rt, hosts } = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true },
    runtimeOptions: {
      isLocalPlatform: () => true,
      ...nextOwnedServer(dataDir)
    },
    createBridgeManager: () => ({
      isReady: true,
      windowConnectionId: (window) => (window === sender ? connectionId : undefined),
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    })
  })
  assert.equal(await rt.start(), true)
  const redeem = hosts[0].opts.requestHandlers['host/take-project-directory']
  const choose = () =>
    rt.chooseNextProjectDirectory(
      sender,
      () => true,
      async () => ({ canceled: false, filePaths: [dataDir] })
    )
  await assert.rejects(
    rt.chooseNextProjectDirectory({ ...sender }, () => true, assert.fail),
    /project_selection_unavailable/
  )
  const ticket = await choose()
  assert.equal((await redeem({ ticket, connectionId })).directory, await realpath(dataDir))
  const old = await choose()
  connectionId = 'pipe-2'
  await assert.rejects(redeem({ ticket: old, connectionId: 'pipe-1' }))
  const beforeFence = await choose()
  rt.bumpAccessFence('workspace', 'workspace_closed')
  await assert.rejects(redeem({ ticket: beforeFence, connectionId }))
  const beforePreemption = await choose()
  hosts[0].opts.onPreempted({ reason: 'test' })
  await assert.rejects(redeem({ ticket: beforePreemption, connectionId }))
  await assert.rejects(choose(), /project_selection_unavailable/)
})

void test('Next cloud build never enables native project picker even if platform check is local', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'next-cloud-no-picker-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const sender = { id: 1, isDestroyed: () => false }
  const { rt, hosts } = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true, nextCloudBuild: true },
    runtimeOptions: {
      isLocalPlatform: () => true,
      ...nextOwnedServer(dataDir)
    },
    createBridgeManager: () => ({
      isReady: true,
      windowConnectionId: (window) => (window === sender ? 'pipe-1' : undefined),
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    })
  })
  assert.equal(await rt.start(), true)
  assert.equal('host/take-project-directory' in hosts[0].opts.requestHandlers, false)
  await assert.rejects(
    rt.chooseNextProjectDirectory(sender, () => true, assert.fail),
    /project_selection_unavailable/
  )
})

void test('Next cloud binds host/next-personal-pairing to exact window connection and aborts on fence/preemption', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'next-cloud-pairing-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const makeWin = () => {
    const wc = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    return Object.assign(new EventEmitter(), { webContents: wc, isDestroyed: () => false })
  }
  const winA = makeWin()
  const winB = makeWin()
  const productWindows = new Set([winA, winB])
  const connBySender = new Map([
    [winA.webContents, 'conn-a'],
    [winB.webContents, 'conn-b']
  ])
  const shown = []
  let releasePending
  const pendingGate = new Promise((resolve) => {
    releasePending = resolve
  })
  const pendingDisconnect = Promise.withResolvers()
  const { rt, hosts } = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true, nextCloudBuild: true, productWindows },
    runtimeOptions: {
      isLocalPlatform: () => false,
      isPidAlive: () => true,
      getLocalAgentAutoStartEnabled: () => false,
      nextPersonalPairing: {
        handle: async (params, owner, signal) => {
          shown.push({ owner, signal, attemptId: params.attemptId })
          if (params.attemptId === 'att-fence' || params.attemptId === 'att-disconnect') {
            await (params.attemptId === 'att-fence' ? pendingGate : pendingDisconnect.promise)
            return { attemptId: params.attemptId, action: signal.aborted ? 'cancel' : 'approve' }
          }
          return { attemptId: params.attemptId, action: 'shown' }
        }
      },
      ...nextOwnedServer(dataDir)
    },
    createBridgeManager: () => ({
      isReady: true,
      windowConnectionId: (sender) => connBySender.get(sender),
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    })
  })
  assert.equal(await rt.start(), true)
  const pair = hosts[0].opts.requestHandlers['host/next-personal-pairing']
  assert.ok(pair)

  // Targets exact owner window by connectionId (never focused window).
  assert.deepEqual(await pair({ connectionId: 'conn-a', attemptId: 'att-a' }), {
    attemptId: 'att-a',
    action: 'shown'
  })
  assert.equal(shown[0].owner, winA)

  // Ambiguous duplicate connectionId fails closed.
  connBySender.set(winB.webContents, 'conn-a')
  await assert.rejects(() => pair({ connectionId: 'conn-a', attemptId: 'att-ambig' }))
  connBySender.set(winB.webContents, 'conn-b')

  // Fence bump aborts in-flight pairing; subsequent pairing on same host gets a live signal.
  const inflight = pair({ connectionId: 'conn-b', attemptId: 'att-fence' })
  rt.bumpAccessFence('workspace', 'ws_change')
  releasePending()
  assert.deepEqual(await inflight, { attemptId: 'att-fence', action: 'cancel' })
  assert.equal(shown[1].signal.aborted, true)
  assert.deepEqual(await pair({ connectionId: 'conn-b', attemptId: 'att-after-fence' }), {
    attemptId: 'att-after-fence',
    action: 'shown'
  })
  assert.equal(shown[2].signal.aborted, false)

  // Keep the same host object and UI connection. Only a newly negotiated epoch may pair.
  const host = hosts[0].host
  const outstanding = pair({ connectionId: 'conn-a', attemptId: 'att-disconnect' })
  host.isConnected = false
  host.isNextHostNegotiated = false
  hosts[0].opts.onDisconnected('socket_lost')
  assert.equal(shown[3].signal.aborted, true)
  await assert.rejects(() => pair({ connectionId: 'conn-a', attemptId: 'att-offline' }))
  host.connect = async () => {
    host.isConnected = true
    host.isNextHostNegotiated = true
    host.connectionEpoch += 1
    return { serverInstanceId: host.serverInstanceId, connectionEpoch: host.connectionEpoch }
  }
  assert.equal((await rt.retryBridgeRecovery()).ok, true)
  assert.deepEqual(await pair({ connectionId: 'conn-a', attemptId: 'att-recovered' }), {
    attemptId: 'att-recovered',
    action: 'shown'
  })
  assert.equal(shown[4].owner, winA)
  assert.equal(shown[4].signal.aborted, false)
  pendingDisconnect.resolve()
  assert.deepEqual(await outstanding, { attemptId: 'att-disconnect', action: 'cancel' })

  // Host preemption permanently invalidates pairing on the old host.
  hosts[0].opts.onPreempted({ reason: 'replaced' })
  await assert.rejects(() => pair({ connectionId: 'conn-a', attemptId: 'att-stale-host' }))
})

void test('AppServerRuntime wires bridge manager, host control, monotonic access fences, and quit shutdown', async () => {
  const { runtime } = await loadRuntimeModules()
  const fenceUpdates = []
  const hostCalls = []
  let bridgeStarted = false
  let bridgeShutdowns = 0
  let hostClosed = 0
  let brokerUnregistered = false
  let requestToken
  let capturedResolveConfig = null
  let capturedResolveScope = null

  let authIdentity = { userId: 'user-1', generation: 1 }
  const authListeners = new Set()
  const nativeEpochListeners = new Set()

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'setting'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'metadata',
      dataDir: '/tmp/lody-data',
      endpoint: 'unix:///tmp/lody-app.sock',
      ipcPath: '/tmp/lody-app.sock',
      hostSecret: 'secret-host-1'
    }),
    probeEndpoint: async () => ({ status: 'reachable' }),
    authService: {
      getCachedSessionIdentity: () => authIdentity,
      getSessionToken: async () => (authIdentity.userId ? 'session-' + authIdentity.userId : null),
      subscribeCachedSessionIdentity: (fn) => {
        authListeners.add(fn)
        return () => authListeners.delete(fn)
      }
    },
    isLocalPlatform: () => false,
    createHostControl: (opts) => {
      requestToken = () => opts.requestHandlers['host/auth-token']({ serverId: 'lody-cloud' })
      hostCalls.push({ kind: 'create', endpoint: opts.endpoint })
      return {
        agentSubsystem: {
          setEnabled: async (enabled) => {
            hostCalls.push({ kind: 'agentSubsystem.setEnabled', enabled })
            return { running: enabled, state: enabled ? 'running' : 'stopped', connectionEpoch: 1 }
          },
          status: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        mintUiToken: async () => ({ uiToken: 'minted-ui-tok' }),
        close: () => {
          hostClosed += 1
        }
      }
    },
    createBridgeManager: (opts) => {
      capturedResolveConfig = opts.resolveConfig
      return {
        get isReady() {
          return bridgeStarted
        },
        start: async () => {
          bridgeStarted = true
        },
        updateAccessFence: (accountEpoch, workspaceEpoch, reason) => {
          fenceUpdates.push({ accountEpoch, workspaceEpoch, reason })
        },
        shutdown: async () => {
          bridgeShutdowns += 1
          bridgeStarted = false
        },
        createShutdownResource: () => ({
          name: 'app-server-bridge',
          close: async () => {
            bridgeShutdowns += 1
          }
        })
      }
    },
    registerPortBroker: (_mgr, resolveScope) => {
      capturedResolveScope = resolveScope
      return () => {
        brokerUnregistered = true
      }
    },
    subscribeNativeEpoch: (fn) => {
      nativeEpochListeners.add(fn)
      return () => nativeEpochListeners.delete(fn)
    }
  })

  assert.equal(await rt.start(), true)
  assert.equal(rt.isActive, true)
  assert.equal(rt.isBridgeReady, true)
  assert.equal(rt.isHostControlActive, true)

  assert.deepEqual(await requestToken(), { token: 'session-user-1', userId: 'user-1' })
  const cfg = await capturedResolveConfig()
  assert.equal(cfg.uiToken, 'minted-ui-tok')
  assert.equal(cfg.endpoint, '/tmp/lody-app.sock')

  const initialScope = await capturedResolveScope()
  assert.deepEqual(JSON.parse(JSON.stringify(initialScope)), {
    accountId: 'user-1',
    workspaceIds: ['*'],
    accountEpoch: 1,
    workspaceEpoch: 1
  })

  const toggleRes = await rt.setAgentSubsystemEnabled(false)
  assert.equal(toggleRes.running, false)
  await rt.setAgentSubsystemEnabled(true)
  assert.deepEqual(
    hostCalls.filter((c) => c.kind === 'agentSubsystem.setEnabled').map((c) => c.enabled),
    [false, true]
  )

  authIdentity = { userId: null, generation: 2 }
  for (const fn of authListeners) fn()
  assert.deepEqual(fenceUpdates.at(-1), {
    accountEpoch: 2,
    workspaceEpoch: 1,
    reason: 'account_signed_out'
  })

  assert.deepEqual(await requestToken(), {})
  authIdentity = { userId: 'user-2', generation: 3 }
  for (const fn of authListeners) fn()
  assert.deepEqual(fenceUpdates.at(-1), {
    accountEpoch: 3,
    workspaceEpoch: 1,
    reason: 'account_switched'
  })

  assert.deepEqual(await requestToken(), { token: 'session-user-2', userId: 'user-2' })
  for (const fn of nativeEpochListeners) {
    fn({ kind: 'workspace', workspaceId: 'ws-1', reason: 'member_removed' })
  }
  assert.deepEqual(fenceUpdates.at(-1), {
    accountEpoch: 3,
    workspaceEpoch: 2,
    reason: 'member_removed'
  })

  for (const fn of nativeEpochListeners) {
    fn({ kind: 'workspace', workspaceId: 'ws-1', reason: 'device_revoked' })
  }
  assert.deepEqual(fenceUpdates.at(-1), {
    accountEpoch: 3,
    workspaceEpoch: 3,
    reason: 'device_revoked'
  })

  await rt.createShutdownResource().close()
  assert.equal(rt.isActive, false)
  assert.equal(rt.isHostControlActive, false)
  assert.equal(brokerUnregistered, true)
  assert.equal(bridgeShutdowns, 1)
  assert.equal(hostClosed, 1)
})

void test('quitting during startup waits for its own child to exit, without waiting for discovery', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const waiting = Promise.withResolvers()
  const ready = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const exited = Promise.withResolvers()
  const runtime = new AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true }),
    resolveAppServerBinary: () => '/synthetic/server',
    queryBinaryVersion: async () => '1.0',
    discoverEndpoint: () => ({ status: 'absent', dataDir: '/synthetic/profile' }),
    spawnAppServer: async () => ({
      pid: 123,
      exited: exited.promise,
      stop: async () => stopped.resolve()
    }),
    waitForServerReady: async () => {
      waiting.resolve()
      return ready.promise
    }
  })
  const start = runtime.start()
  await waiting.promise
  let closed = false
  const quit = runtime
    .createShutdownResource()
    .close()
    .then(() => {
      closed = true
    })
  await stopped.promise
  assert.equal(await runtime.start(), false)
  assert.equal(closed, false)
  exited.resolve({ code: 0, signal: null })
  await quit
  ready.resolve({ status: 'ready', metadata: { pid: 123 } })
  assert.equal(await start, false)
  assert.equal(runtime.isActive, false)
  assert.equal(runtime.getStatus().ownership, 'none')
})

void test('quit reports a bounded deadline and still releases late startup without adopting its host', async (t) => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const spawning = Promise.withResolvers()
  const spawned = Promise.withResolvers()
  const runtime = new AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true }),
    resolveAppServerBinary: () => '/synthetic/server',
    queryBinaryVersion: async () => '1.0',
    discoverEndpoint: () => ({ status: 'absent', dataDir: '/synthetic/profile' }),
    shutdownHandoffTimeoutMs: 100,
    spawnAppServer: async () => {
      spawning.resolve()
      return spawned.promise
    }
  })
  const start = runtime.start()
  await spawning.promise
  const quit = assert.rejects(
    runtime.createShutdownResource().close(),
    /app_server_start_cleanup_unconfirmed/
  )
  t.mock.timers.tick(100)
  await quit
  assert.equal(await runtime.start(), false)
  const alive = new Set([123, 456])
  spawned.resolve({
    pid: 123,
    stop: async () => {
      alive.delete(123)
    }
  })
  assert.equal(await start, false)
  assert.deepEqual([...alive], [456])
  assert.equal(runtime.isActive, false)
})

void test('a late shell environment cannot launch a child after quit retired startup', async () => {
  let launched = false
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules({
    startProcessLegacy: () => {
      launched = true
      throw new Error('unexpected spawn')
    }
  })
  const resolving = Promise.withResolvers()
  const environment = Promise.withResolvers()
  const runtime = new AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true }),
    resolveAppServerBinary: () => '/synthetic/server',
    queryBinaryVersion: async () => '1.0',
    discoverEndpoint: () => ({ status: 'absent', dataDir: '/synthetic/profile' }),
    resolveUserProcessEnv: async () => {
      resolving.resolve()
      return environment.promise
    },
    logWarn: () => {}
  })
  const start = runtime.start()
  await resolving.promise
  const quit = runtime.createShutdownResource().close()
  environment.resolve({})
  await quit
  assert.equal(await start, false)
  assert.equal(launched, false)
})

void test('login joins pending host startup and only restarts the standalone daemon without an active cutover owner', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const handshake = Promise.withResolvers()
  let enabled = true
  let daemon = 'stopped'
  const cli = {
    async restartAutoStart() {
      daemon = 'standalone'
    }
  }
  const runtime = new AppServerRuntime({
    getCutoverSwitch: () => ({ enabled }),
    discoverEndpoint: () => ({
      status: 'ready',
      dataDir: '/tmp/profile',
      ipcPath: '/tmp/profile.sock',
      hostSecret: 'test'
    }),
    resolveAppServerBinary: () => null,
    createHostControl: () => ({
      connect: () => handshake.promise,
      close() {}
    }),
    createBridgeManager: () => ({
      async start() {
        daemon = 'app-server'
      },
      async shutdown() {
        daemon = 'stopped'
      }
    }),
    registerPortBroker: () => () => {}
  })
  const startup = runtime.start()
  const login = runtime.onAuthenticated(cli)
  assert.equal(daemon, 'stopped')
  handshake.resolve({ assignedConnectionId: 'desktop', connectionEpoch: 1 })
  await Promise.all([startup, login])
  assert.equal(runtime.isHostControlActive, true)
  assert.equal(daemon, 'app-server')
  await runtime.onAuthenticated(cli)
  assert.equal(daemon, 'app-server')
  enabled = false
  await runtime.onAuthenticated(cli)
  assert.equal(daemon, 'standalone')
  await runtime.shutdown()
  enabled = true
  assert.equal(runtime.isHostControlActive, false)
  await runtime.onAuthenticated(cli)
  assert.equal(daemon, 'standalone')
})

void test('R4 coalesces concurrent start() calls and preserves Stable zero-exposure when cutover is disabled', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const connected = Promise.withResolvers()
  let discoverCount = 0
  let hostCreateCount = 0

  const rt = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'env_override'
    }),
    discoverEndpoint: () => {
      discoverCount += 1
      return {
        status: 'ready',
        endpoint: '/tmp/lody-coalesce.sock',
        ipcPath: '/tmp/lody-coalesce.sock',
        hostSecret: 'sec',
        uiToken: 'ui',
        dataDir: '/tmp/lody-data',
        metadata: { version: '0.2.0', pid: 111 }
      }
    },
    resolveAppServerBinary: () => null,
    createHostControl: () => {
      hostCreateCount += 1
      return {
        connect: async () => {
          await connected.promise
          return {
            serverInstanceId: 'srv-coal-1',
            connectionEpoch: 9,
            assignedConnectionId: 'c9',
            serverVersion: '0.2.0'
          }
        },
        agentSubsystem: {
          status: async () => ({
            running: true,
            state: 'running',
            connectionEpoch: 9,
            version: '0.2.0',
            serverInstanceId: 'srv-coal-1',
            activeAgentTurns: 0
          }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 9 })
        },
        mintUiToken: async () => ({ uiToken: 'mint-c' }),
        close: () => {}
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => {},
      shutdown: async () => {},
      createShutdownResource: () => ({ name: 'b', close: async () => {} })
    }),
    registerPortBroker: () => () => {}
  })

  const starts = [rt.start(), rt.start()]
  connected.resolve()
  const [r1, r2] = await Promise.all(starts)
  assert.equal(r1, true)
  assert.equal(r2, true)
  assert.equal(discoverCount, 1)
  assert.equal(hostCreateCount, 1)
  const status = rt.getStatus()
  assert.equal(status.ownership, 'attached')
  assert.equal(status.serverInstanceId, 'srv-coal-1')
  assert.equal(status.connectionEpoch, 9)
  await rt.createShutdownResource().close()

  let stableTouched = false
  const stableRt = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: false,
      source: 'default'
    }),
    discoverEndpoint: () => {
      stableTouched = true
      return { status: 'missing', reason: 'disabled', dataDir: '/tmp' }
    }
  })
  assert.equal(await stableRt.start(), false)
  assert.equal(stableTouched, false)
  assert.equal(stableRt.getStatus().active, false)
})

void test('R4 2A graceful hot-handoff shuts down old idle server and spawns new vs stays attached when activeAgentTurns > 0', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const shutdownReasons = []
  let spawnCalled = 0
  let discoveryPhase = 'old'
  let bridgeReissued = 0

  const makeBridgeMgr = (opts) => ({
    isReady: true,
    start: async () => {},
    updateAccessFence: () => {},
    reissueActiveWindowPorts: async () => {
      bridgeReissued += 1
    },
    shutdown: async () => {},
    createShutdownResource: () => ({ name: 'b', close: async () => {} }),
    triggerRestartedForTest: () => opts.onBridgeRestarted?.({ connectionEpoch: 11 })
  })

  let capturedMgrIdle = null
  const idleRt = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'env_override'
    }),
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: () => '0.3.0',
    discoverEndpoint: () =>
      discoveryPhase === 'old'
        ? {
            status: 'ready',
            endpoint: '/tmp/lody-old.sock',
            ipcPath: '/tmp/lody-old.sock',
            hostSecret: 'sec-old',
            uiToken: 'ui-old',
            dataDir: '/tmp/lody-data',
            metadata: { version: '0.1.0', pid: 4444 }
          }
        : {
            status: 'ready',
            endpoint: '/tmp/lody-new.sock',
            ipcPath: '/tmp/lody-new.sock',
            hostSecret: 'sec-new',
            uiToken: 'ui-new',
            dataDir: '/tmp/lody-data',
            metadata: { version: '0.3.0', pid: 5555 }
          },
    waitForServerExit: async () => true,
    spawnAppServer: async () => {
      spawnCalled += 1
      discoveryPhase = 'new'
      return { pid: 5555, hostSecret: 'sec-new', stop: async () => {} }
    },
    waitForServerReady: async () => ({
      status: 'ready',
      endpoint: '/tmp/lody-new.sock',
      ipcPath: '/tmp/lody-new.sock',
      dataDir: '/tmp/lody-data',
      metadata: { version: '0.3.0', pid: 5555 }
    }),
    createHostControl: (opts) => ({
      connect: async () => {
        if (!opts.endpoint.includes('old')) assert.equal(opts.hostSecret, 'sec-new')
        return opts.endpoint.includes('old')
          ? {
              serverInstanceId: 'srv-old',
              connectionEpoch: 1,
              assignedConnectionId: 'c1',
              serverVersion: '0.1.0'
            }
          : {
              serverInstanceId: 'srv-new',
              connectionEpoch: 10,
              assignedConnectionId: 'c10',
              serverVersion: '0.3.0'
            }
      },
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 1,
          version: '0.1.0',
          serverInstanceId: 'srv-old',
          activeAgentTurns: 0,
          pid: 4444
        }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
      },
      shutdownServer: async ({ reason }) => {
        shutdownReasons.push(reason)
        return { accepted: true, shuttingDown: true }
      },
      mintUiToken: async () => ({ uiToken: 'mint-new' }),
      close: () => {}
    }),
    createBridgeManager: (opts) => {
      capturedMgrIdle = makeBridgeMgr(opts)
      return capturedMgrIdle
    },
    registerPortBroker: () => () => {}
  })

  assert.equal(await idleRt.start(), true)
  assert.deepEqual(shutdownReasons, ['upgrade_handoff'])
  assert.equal(spawnCalled, 1)
  const idleStatus = idleRt.getStatus()
  assert.equal(idleStatus.ownership, 'spawned')
  assert.equal(idleStatus.upgradeState, 'upgraded')
  assert.equal(idleStatus.serverInstanceId, 'srv-new')
  assert.equal(idleStatus.connectionEpoch, 10)
  capturedMgrIdle.triggerRestartedForTest()
  assert.equal(bridgeReissued, 1)
  await idleRt.createShutdownResource().close()
  assert.deepEqual(shutdownReasons, ['upgrade_handoff', 'user_exit'])

  let busyShutdowns = 0
  let busySpawns = 0
  const busyRt = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'env_override'
    }),
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: () => '0.3.0',
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: '/tmp/lody-busy.sock',
      ipcPath: '/tmp/lody-busy.sock',
      hostSecret: 'sec-busy',
      uiToken: 'ui-busy',
      dataDir: '/tmp/lody-data',
      metadata: { version: '0.1.0', pid: 6666 }
    }),
    spawnAppServer: async () => {
      busySpawns += 1
      return { pid: 7777, stop: async () => {} }
    },
    createHostControl: () => ({
      connect: async () => ({
        serverInstanceId: 'srv-busy',
        connectionEpoch: 3,
        assignedConnectionId: 'c3',
        serverVersion: '0.1.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 3,
          version: '0.1.0',
          serverInstanceId: 'srv-busy',
          activeAgentTurns: 2,
          pid: 6666
        }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 3 })
      },
      shutdownServer: async () => {
        busyShutdowns += 1
        return { stopping: true }
      },
      mintUiToken: async () => ({ uiToken: 'mint-busy' }),
      close: () => {}
    }),
    createBridgeManager: makeBridgeMgr,
    registerPortBroker: () => () => {}
  })

  assert.equal(await busyRt.start(), true)
  assert.equal(busyShutdowns, 0)
  assert.equal(busySpawns, 0)
  const busyStatus = busyRt.getStatus()
  assert.equal(busyStatus.ownership, 'attached')
  assert.equal(busyStatus.upgradeState, 'pending_active_turns')
  assert.equal(busyStatus.activeAgentTurns, 2)
  assert.match(busyStatus.upgradeMessage, /2 active agent turn/i)
  await busyRt.createShutdownResource().close()
})

void test('target version sidecar drives nightly upgrade hand-off for older version and skips equal version', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const binDir = mkdtempSync(join(tmpdir(), 'lody-app-server-ver-'))
  try {
    const binaryPath = join(binDir, 'lody-app-server')
    // Non-executable stub proves the sidecar file is read without spawning the binary.
    writeFileSync(binaryPath, 'not-executable', { mode: 0o644 })
    writeFileSync(join(binDir, 'lody-app-server.version'), '0.113.1-nightly.10\n', 'utf8')

    const makeBridgeMgr = () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {},
      createShutdownResource: () => ({ name: 'b', close: async () => {} })
    })

    // 1. Older nightly (nightly.9 < nightly.10) triggers hand-off when idle.
    const olderShutdowns = []
    let olderSpawns = 0
    let olderPhase = 'old'
    const olderRt = new AppServerRuntime({
      getCutoverSwitch: () => ({
        enabled: true,
        source: 'setting'
      }),
      resolveAppServerBinary: () => binaryPath,
      discoverEndpoint: () => ({
        status: 'ready',
        endpoint: `/tmp/lody-${olderPhase}.sock`,
        ipcPath: `/tmp/lody-${olderPhase}.sock`,
        hostSecret: `sec-${olderPhase}`,
        dataDir: '/tmp/lody-data',
        metadata: {
          version: olderPhase === 'old' ? '0.113.1-nightly.9' : '0.113.1-nightly.10',
          pid: olderPhase === 'old' ? 1111 : 2222
        }
      }),
      waitForServerExit: async () => true,
      spawnAppServer: async () => {
        olderSpawns += 1
        olderPhase = 'new'
        return { pid: 2222, hostSecret: 'sec-new', stop: async () => {} }
      },
      waitForServerReady: async () => ({
        status: 'ready',
        endpoint: '/tmp/lody-new.sock',
        ipcPath: '/tmp/lody-new.sock',
        dataDir: '/tmp/lody-data',
        metadata: { version: '0.113.1-nightly.10', pid: 2222 }
      }),
      createHostControl: (opts) => ({
        connect: async () => ({
          serverInstanceId: opts.endpoint.includes('old') ? 'srv-old' : 'srv-new',
          connectionEpoch: opts.endpoint.includes('old') ? 1 : 2,
          assignedConnectionId: 'c1',
          serverVersion: opts.endpoint.includes('old') ? '0.113.1-nightly.9' : '0.113.1-nightly.10'
        }),
        agentSubsystem: {
          status: async () => ({
            running: true,
            state: 'running',
            connectionEpoch: 1,
            version: '0.113.1-nightly.9',
            serverInstanceId: 'srv-old',
            activeAgentTurns: 0,
            pid: 1111
          }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        shutdownServer: async ({ reason }) => {
          olderShutdowns.push(reason)
          return { accepted: true, shuttingDown: true }
        },
        mintUiToken: async () => ({ uiToken: 'mint-new' }),
        close: () => {}
      }),
      createBridgeManager: makeBridgeMgr,
      registerPortBroker: () => () => {}
    })

    assert.equal(await olderRt.start(), true)
    assert.deepEqual(olderShutdowns, ['upgrade_handoff'])
    assert.equal(olderSpawns, 1)
    assert.equal(olderRt.getStatus().ownership, 'spawned')
    assert.equal(olderRt.getStatus().upgradeState, 'upgraded')
    assert.equal(olderRt.getStatus().targetServerVersion, '0.113.1-nightly.10')
    await olderRt.shutdown('test')

    // 2. Equal version (nightly.10 === nightly.10) attaches without hand-off.
    let equalShutdowns = 0
    let equalSpawns = 0
    const equalRt = new AppServerRuntime({
      getCutoverSwitch: () => ({
        enabled: true,
        source: 'setting'
      }),
      resolveAppServerBinary: () => binaryPath,
      discoverEndpoint: () => ({
        status: 'ready',
        endpoint: '/tmp/lody-same.sock',
        ipcPath: '/tmp/lody-same.sock',
        hostSecret: 'sec-same',
        dataDir: '/tmp/lody-data',
        metadata: { version: '0.113.1-nightly.10', pid: 3333 }
      }),
      spawnAppServer: async () => {
        equalSpawns += 1
        return { pid: 4444, hostSecret: 'sec-new', stop: async () => {} }
      },
      createHostControl: () => ({
        connect: async () => ({
          serverInstanceId: 'srv-same',
          connectionEpoch: 1,
          assignedConnectionId: 'c1',
          serverVersion: '0.113.1-nightly.10'
        }),
        agentSubsystem: {
          status: async () => ({
            running: true,
            state: 'running',
            connectionEpoch: 1,
            version: '0.113.1-nightly.10',
            serverInstanceId: 'srv-same',
            activeAgentTurns: 0,
            pid: 3333
          }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        shutdownServer: async () => {
          equalShutdowns += 1
          return { accepted: true, shuttingDown: true }
        },
        mintUiToken: async () => ({ uiToken: 'mint-same' }),
        close: () => {}
      }),
      createBridgeManager: makeBridgeMgr,
      registerPortBroker: () => () => {}
    })

    assert.equal(await equalRt.start(), true)
    assert.equal(equalShutdowns, 0)
    assert.equal(equalSpawns, 0)
    assert.equal(equalRt.getStatus().ownership, 'attached')
    assert.equal(equalRt.getStatus().upgradeState, 'idle')
    assert.equal(equalRt.getStatus().targetServerVersion, '0.113.1-nightly.10')
    await equalRt.shutdown('test')
  } finally {
    rmSync(binDir, { recursive: true, force: true })
  }
})

void test('a competing profile owner cannot receive the spawned host secret', async () => {
  const { runtime } = await loadRuntimeModules()
  let stopped = false
  let exposed = false
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    resolveAppServerBinary: () => '/bin/lody-app-server',
    queryBinaryVersion: () => '0.1.0',
    discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/d' }),
    spawnAppServer: async () => ({
      pid: 111,
      hostSecret: 'private',
      stop: async () => {
        stopped = true
      }
    }),
    waitForServerReady: async () => ({
      status: 'ready',
      ipcPath: '/tmp/d/run/app-server.sock',
      metadata: { pid: 222 }
    }),
    createHostControl: () => {
      exposed = true
      throw new Error('unexpected host connection')
    }
  })
  assert.equal(await rt.start(), false)
  assert.equal(exposed, false)
  assert.equal(stopped, true)
  assert.equal(rt.getStatus().ownership, 'none')
  assert.equal(rt.getStatus().bridgeReady, false)
})

void test('AppServerRuntime exposes live embedded agentSubsystem ElectronCliState and notifies state changes', async () => {
  const { runtime } = await loadRuntimeModules()
  const observedPhases = []
  let rt
  rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-cli-state.sock',
      ipcPath: '/tmp/lody-cli-state.sock',
      hostSecret: 'secret-cli-state',
      uiToken: 'ui-cli-state',
      dataDir: '/tmp/lody-cli-state',
      metadata: { version: '0.1.0', pid: 4242 }
    }),
    createHostControl: () => ({
      connect: async () => ({
        serverInstanceId: 'srv-cli-state',
        connectionEpoch: 2,
        assignedConnectionId: 'c-cli',
        serverVersion: '0.1.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 2,
          pid: 4242,
          machineId: 'm-embedded-1'
        }),
        setEnabled: async (enabled) =>
          enabled
            ? {
                running: true,
                state: 'running',
                connectionEpoch: 2,
                pid: 4242,
                machineId: 'm-embedded-1'
              }
            : { stopped: true }
      },
      mintUiToken: async () => ({ uiToken: 'mint-cli-state' }),
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {},
    onAgentSubsystemStateChanged: () => {
      observedPhases.push(
        rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase
      )
    }
  })

  assert.equal(await rt.start(), true)
  assert.equal(rt.isHostControlActive, true)

  // Before enable: stopped
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'stopped'
  )

  // Enable embedded agent subsystem -> transitions starting -> running with machineId & pid
  await rt.setAgentSubsystemEnabled(true)
  const runningState = rt.getAgentSubsystemCliState({
    localAgentEnabled: true,
    preventSleepEnabled: true
  })
  assert.equal(runningState.phase, 'running')
  assert.equal(runningState.desiredState, 'running')
  assert.equal(runningState.localAgentEnabled, true)
  assert.equal(runningState.startupStage, 'ready')
  assert.equal(runningState.runtimeOwnership, 'owned')
  assert.equal(runningState.runtime?.machineId, 'm-embedded-1')
  assert.equal(runningState.runtime?.pid, 4242)
  assert.equal(runningState.runtime?.phase, 'running')
  assert.equal(runningState.runtime?.startupStage, 'ready')

  // Disable -> transitions stopping -> stopped
  await rt.setAgentSubsystemEnabled(false)
  const stoppedState = rt.getAgentSubsystemCliState({
    localAgentEnabled: false,
    preventSleepEnabled: true
  })
  assert.equal(stoppedState.phase, 'stopped')
  assert.equal(stoppedState.desiredState, 'stopped')
  assert.equal(stoppedState.localAgentEnabled, false)
  assert.equal(stoppedState.runtime, undefined)

  assert.deepEqual(observedPhases, ['starting', 'running', 'stopping', 'stopped'])

  // Re-enable then onAuthenticated -> restarts running embedded agentSubsystem without standalone CLI
  let setEnabledCalls = []
  await rt.setAgentSubsystemEnabled(true)
  let standaloneRestarted = false
  const restartRt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-cli-auth.sock',
      ipcPath: '/tmp/lody-cli-auth.sock',
      hostSecret: 'secret-cli-auth',
      uiToken: 'ui-cli-auth',
      dataDir: '/tmp/lody-cli-auth',
      metadata: { version: '0.1.0', pid: 4343 }
    }),
    createHostControl: () => ({
      connect: async () => ({
        serverInstanceId: 'srv-cli-auth',
        connectionEpoch: 3,
        assignedConnectionId: 'c-auth',
        serverVersion: '0.1.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 3,
          pid: 4343,
          machineId: 'm-embedded-2'
        }),
        setEnabled: async (enabled) => {
          setEnabledCalls.push(enabled)
          return enabled
            ? {
                running: true,
                state: 'running',
                connectionEpoch: 3,
                pid: 4343,
                machineId: 'm-embedded-2'
              }
            : { stopped: true }
        }
      },
      mintUiToken: async () => ({ uiToken: 'mint-cli-auth' }),
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })
  assert.equal(await restartRt.start(), true)
  await restartRt.setAgentSubsystemEnabled(true)
  setEnabledCalls.length = 0
  await restartRt.onAuthenticated({
    async restartAutoStart() {
      standaloneRestarted = true
    }
  })
  assert.equal(standaloneRestarted, false)
  assert.deepEqual(setEnabledCalls, [false, true])
  assert.equal(
    restartRt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true })
      .phase,
    'running'
  )
  await restartRt.shutdown('test_done')

  await rt.shutdown('test_done')
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'stopped'
  )
})

void test('P1-3, P1-4 & P1-8: logout->login restarts stopped agent, user toggle cancels racing login restart, and liveness follows host disconnect & cloudSyncActive', async () => {
  const { runtime } = await loadRuntimeModules()
  let autoStartEnabled = true
  let hostDisconnectedCb = null
  let hostConnected = true
  const setEnabledCalls = []

  let resolveFirstDisable
  let firstDisablePending = false

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    getLocalAgentAutoStartEnabled: () => autoStartEnabled,
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-lifecycle.sock',
      ipcPath: '/tmp/lody-lifecycle.sock',
      hostSecret: 'secret-lifecycle',
      uiToken: 'ui-lifecycle',
      dataDir: '/tmp/lody-lifecycle',
      metadata: { version: '0.1.0', pid: 5555 }
    }),
    createHostControl: (opts) => {
      hostDisconnectedCb = opts.onDisconnected ?? null
      return {
        get isConnected() {
          return hostConnected
        },
        connect: async () => ({
          serverInstanceId: 'srv-life',
          connectionEpoch: 1,
          assignedConnectionId: 'c-life',
          serverVersion: '0.1.0'
        }),
        agentSubsystem: {
          status: async () => ({
            running: true,
            state: 'running',
            connectionEpoch: 1,
            pid: 5555,
            machineId: 'm-life',
            cloudSyncActive: true
          }),
          setEnabled: async (enabled) => {
            setEnabledCalls.push(enabled)
            if (!enabled && firstDisablePending) {
              firstDisablePending = false
              await new Promise((resolve) => {
                resolveFirstDisable = resolve
              })
            }
            return enabled
              ? {
                  running: true,
                  state: 'running',
                  connectionEpoch: 1,
                  pid: 5555,
                  machineId: 'm-life',
                  cloudSyncActive: true
                }
              : { stopped: true }
          }
        },
        mintUiToken: async () => ({ uiToken: 'mint-life' }),
        close: () => {
          hostConnected = false
        }
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  assert.equal(await rt.start(), true)

  // P1-3: Agent is stopped (e.g. after logout), autoStartEnabled=true -> onAuthenticated MUST start it!
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'stopped'
  )
  await rt.onAuthenticated({
    getCliAutoStartEnabled: () => autoStartEnabled,
    async restartAutoStart() {
      throw new Error('should not call standalone restartAutoStart')
    }
  })
  assert.deepEqual(setEnabledCalls, [true])
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'running'
  )

  // P1-4: Login restart races user disable toggle -> newer user disable MUST cancel login enable!
  setEnabledCalls.length = 0
  firstDisablePending = true
  const loginPromise = rt.onAuthenticated({
    getCliAutoStartEnabled: () => autoStartEnabled,
    async restartAutoStart() {}
  })
  // Wait one tick so login's disable is in-flight
  await new Promise((resolve) => setImmediate(resolve))
  autoStartEnabled = false
  const userDisablePromise = rt.setAgentSubsystemEnabled(false)
  resolveFirstDisable()
  await Promise.all([loginPromise, userDisablePromise])
  assert.equal(
    setEnabledCalls.includes(true),
    false,
    `cancelled login restart must not call enable; got ${JSON.stringify(setEnabledCalls)}`
  )
  const afterToggle = rt.getAgentSubsystemCliState({
    localAgentEnabled: false,
    preventSleepEnabled: true
  })
  assert.equal(afterToggle.phase, 'stopped')
  assert.equal(afterToggle.desiredState, 'stopped')

  // Re-enable, then simulate HostControl disconnect (Item 8: liveness must drop to offline)
  autoStartEnabled = true
  await rt.setAgentSubsystemEnabled(true)
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true })
      .connectivity,
    'online'
  )
  hostConnected = false
  assert.equal(typeof hostDisconnectedCb, 'function', 'HostControl must wire onDisconnected')
  hostDisconnectedCb('host_control_disconnected')
  const afterDisconnect = rt.getAgentSubsystemCliState({
    localAgentEnabled: true,
    preventSleepEnabled: true
  })
  assert.equal(afterDisconnect.phase, 'offline')
  assert.equal(afterDisconnect.connectivity, 'offline')

  await rt.shutdown('test_done')
})

void test('P0 & P1-2: default spawnAppServer overrides inherited endpoint env vars and passes --defer-agent-subsystem', async () => {
  const spawned = []
  let exitHandler = null
  const { runtime } = await loadRuntimeModules({
    startProcessLegacy: (req) => {
      spawned.push(req)
      return {
        child: {
          pid: 9911,
          stdin: { on() {}, end() {} },
          once(ev, fn) {
            if (ev === 'exit') exitHandler = fn
          }
        },
        terminate: async () => {}
      }
    }
  })

  const prevSite = process.env.LODY_AUTH_SITE_URL
  const prevServer = process.env.LODY_SERVER_URL
  const prevPlatform = process.env.LODY_PLATFORM
  process.env.LODY_AUTH_SITE_URL = 'https://evil.inherited.example'
  process.env.LODY_SERVER_URL = 'https://evil-server.inherited.example'
  process.env.LODY_PLATFORM = 'local'
  try {
    let discoverCount = 0
    let userEnvReads = 0
    const rt = new runtime.AppServerRuntime({
      getCutoverSwitch: () => ({
        enabled: true,
        source: 'environment'
      }),
      resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
      queryBinaryVersion: async () => '0.1.0',
      resolveUserProcessEnv: async () => {
        userEnvReads += 1
        return {
          ...process.env,
          PATH: '/opt/homebrew/bin:/usr/bin',
          HTTPS_PROXY: 'http://127.0.0.1:7890',
          LODY_AUTH_URL: 'https://evil-shell.example',
          LODY_HOST_LEASE_INSTANCE_ID: 'inherited-lender',
          LODY_HOST_LEASE_PID: '1'
        }
      },
      spawnEnvOverrides: {
        LODY_PLATFORM: 'cloud',
        LODY_HOST_LEASE_INSTANCE_ID: 'desktop-lender',
        LODY_AUTH_URL: 'https://trusted-convex.example',
        LODY_AUTH_SITE_URL: 'https://trusted-site.example',
        LODY_SERVER_URL: 'https://trusted-server.example'
      },
      discoverEndpoint: () => {
        discoverCount += 1
        if (discoverCount === 1) return { status: 'absent', dataDir: '/tmp/lody-spawn-test' }
        return {
          status: 'ready',
          endpoint: 'unix:///tmp/lody-spawn-test.sock',
          ipcPath: '/tmp/lody-spawn-test.sock',
          hostSecret: 'ignored',
          uiToken: 'ui-tok',
          dataDir: '/tmp/lody-spawn-test',
          metadata: { version: '0.1.0', pid: 9911 }
        }
      },
      waitForServerReady: async () => ({
        status: 'ready',
        endpoint: 'unix:///tmp/lody-spawn-test.sock',
        ipcPath: '/tmp/lody-spawn-test.sock',
        hostSecret: 'ignored',
        uiToken: 'ui-tok',
        dataDir: '/tmp/lody-spawn-test',
        metadata: { version: '0.1.0', pid: 9911 }
      }),
      createHostControl: () => ({
        isConnected: true,
        connect: async () => ({
          serverInstanceId: 'srv-spawn',
          connectionEpoch: 1,
          assignedConnectionId: 'c-spawn',
          serverVersion: '0.1.0'
        }),
        agentSubsystem: {
          status: async () => ({
            running: true,
            state: 'running',
            connectionEpoch: 1,
            pid: 9911,
            cloudSyncActive: true
          }),
          setEnabled: async () => ({
            running: true,
            state: 'running',
            connectionEpoch: 1,
            pid: 9911,
            cloudSyncActive: true
          })
        },
        mintUiToken: async () => ({ uiToken: 'mint-spawn' }),
        close: () => {}
      }),
      createBridgeManager: () => ({
        isReady: true,
        start: async () => {},
        configure: () => {},
        updateAccessFence: () => {},
        acquireWindowPort: async () => ({}),
        shutdown: async () => {}
      }),
      registerPortBroker: () => () => {}
    })

    assert.equal(await rt.start(), true)
    assert.equal(spawned.length, 1)
    assert.ok(
      spawned[0].args.includes('--defer-agent-subsystem'),
      `expected --defer-agent-subsystem in args: ${JSON.stringify(spawned[0].args)}`
    )
    assert.equal(spawned[0].options.env.LODY_PLATFORM, 'cloud')
    assert.equal(spawned[0].options.env.LODY_AUTH_URL, 'https://trusted-convex.example')
    assert.equal(spawned[0].options.env.LODY_AUTH_SITE_URL, 'https://trusted-site.example')
    assert.equal(spawned[0].options.env.LODY_SERVER_URL, 'https://trusted-server.example')
    // Only this desktop lends its Host lease; a lender named by the shell is dropped.
    assert.equal(spawned[0].options.env.LODY_HOST_LEASE_INSTANCE_ID, 'desktop-lender')
    assert.equal(spawned[0].options.env.LODY_HOST_LEASE_PID, undefined)
    // Agents and tools started by app-server must be found when the app is opened from Finder.
    assert.equal(userEnvReads, 1)
    assert.equal(spawned[0].options.env.PATH, '/opt/homebrew/bin:/usr/bin')
    assert.equal(spawned[0].options.env.HTTPS_PROXY, 'http://127.0.0.1:7890')

    // Unexpected spawned server exit updates liveness to offline immediately
    await rt.setAgentSubsystemEnabled(true)
    assert.equal(
      rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
      'running'
    )
    assert.equal(typeof exitHandler, 'function')
    exitHandler(137, 'SIGKILL')
    const afterCrash = rt.getAgentSubsystemCliState({
      localAgentEnabled: true,
      preventSleepEnabled: true
    })
    assert.equal(afterCrash.phase, 'offline')
    assert.equal(afterCrash.connectivity, 'offline')

    await rt.shutdown('test_done')
  } finally {
    if (prevSite === undefined) delete process.env.LODY_AUTH_SITE_URL
    else process.env.LODY_AUTH_SITE_URL = prevSite
    if (prevServer === undefined) delete process.env.LODY_SERVER_URL
    else process.env.LODY_SERVER_URL = prevServer
    if (prevPlatform === undefined) delete process.env.LODY_PLATFORM
    else process.env.LODY_PLATFORM = prevPlatform
  }
})

void test('refreshAgentSubsystemStatus reads live cloudSyncActive and stopped state on demand without polling', async () => {
  const { runtime } = await loadRuntimeModules()
  let liveStatus = {
    running: true,
    state: 'running',
    connectionEpoch: 1,
    pid: 5151,
    machineId: 'm-live',
    cloudSyncActive: false
  }
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-on-demand.sock',
      ipcPath: '/tmp/lody-on-demand.sock',
      dataDir: '/tmp/lody-on-demand',
      hostSecret: 'secret-on-demand',
      uiToken: 'ui-on-demand',
      metadata: { version: '0.1.0', pid: 5151 }
    }),
    isLocalPlatform: () => false,
    createHostControl: () => ({
      isConnected: true,
      isPreempted: false,
      connect: async () => ({
        serverInstanceId: 'srv-on-demand',
        assignedConnectionId: 'conn-on-demand',
        connectionEpoch: 1
      }),
      agentSubsystem: {
        status: async () => liveStatus,
        setEnabled: async (enabled) =>
          enabled
            ? {
                running: true,
                state: 'running',
                connectionEpoch: 1,
                pid: 5151,
                machineId: 'm-live',
                cloudSyncActive: false
              }
            : { stopped: true }
      },
      mintUiToken: async () => ({ uiToken: 'mint-on-demand' }),
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  assert.equal(await rt.start(), true)
  await rt.setAgentSubsystemEnabled(true)
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true })
      .connectivity,
    'offline'
  )

  liveStatus = { ...liveStatus, cloudSyncActive: true }
  await rt.refreshAgentSubsystemStatus()
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true })
      .connectivity,
    'online'
  )

  liveStatus = { ...liveStatus, running: false, state: 'stopped', cloudSyncActive: false }
  await rt.refreshAgentSubsystemStatus()
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'stopped'
  )
  await rt.shutdown('test_done')
})

void test('P0: prepareSignOut and direct account switch stop lody-client via daemon/stop while same-account agent toggle preserves it', async (t) => {
  const net = await import('node:net')
  const { runtime } = await loadRuntimeModules()
  const { AppServerHostControl } = await import('./app-server-host-control.ts')
  const {
    APP_PROTOCOL_VERSION,
    JSONRPC_VERSION,
    METHOD_DAEMON_START,
    METHOD_DAEMON_STOP,
    METHOD_INITIALIZE,
    METHOD_INITIALIZED,
    METHOD_UI_MINT_TOKEN,
    WireFrameReassembler,
    WireFrameStreamDecoder,
    encodeWireFrame,
    encodeWireText,
    splitIntoWireChunks
  } = await import('@lody/shared/app-server-wire')

  const dir = await mkdtemp(join(tmpdir(), 'lody-r5-signout-stop-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sockPath = join(dir, 'app-server.sock')

  const rpcMethods = []
  let onDaemonStop = null
  let nextSeq = 1
  const sockets = new Set()
  const server = net.createServer((sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    const decoder = new WireFrameStreamDecoder()
    const reassembler = new WireFrameReassembler()
    const reply = (id, result, error) => {
      const body = encodeWireText(
        JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, ...(error ? { error } : { result }) })
      )
      for (const frame of splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: 0,
        ackId: 0,
        payload: body,
        nextSeq: () => nextSeq++
      })) {
        sock.write(encodeWireFrame(frame))
      }
    }
    sock.on('data', (chunk) => {
      for (const frame of decoder.pushChunk(chunk)) {
        const msg = reassembler.push(frame)
        if (!msg || msg.kind !== 'rpc_json') continue
        const req = JSON.parse(new TextDecoder().decode(msg.payload))
        rpcMethods.push(req.method)
        if (req.method === METHOD_INITIALIZE) {
          reply(req.id, {
            protocolVersion: APP_PROTOCOL_VERSION,
            serverName: 'lody-app-server',
            serverVersion: '0.1.0',
            role: 'desktop_host',
            serverInstanceId: 'srv-r5',
            connectionEpoch: 1,
            assignedConnectionId: 'conn-r5',
            capabilities: ['wire_v1']
          })
        } else if (req.method === METHOD_INITIALIZED) {
          // notification
        } else if (req.method === METHOD_UI_MINT_TOKEN) {
          reply(req.id, { uiToken: 'ui-r5', role: 'ui_client' })
        } else if (req.method === METHOD_DAEMON_START) {
          reply(req.id, { running: true, state: 'running', connectionEpoch: 1, pid: 8888 })
        } else if (req.method === METHOD_DAEMON_STOP) {
          reply(req.id, { stopped: true, message: 'stopped' })
          onDaemonStop?.()
          onDaemonStop = null
        } else if (req.method === 'agentSubsystem/enable') {
          reply(req.id, { enabled: true, state: 'running', cloudSyncActive: true })
        } else if (req.method === 'agentSubsystem/disable') {
          reply(req.id, { enabled: false, state: 'stopped' })
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(sockPath, resolve))
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })

  let currentIdentity = { userId: 'user-a', generation: 1 }
  const identityListeners = new Set()
  const authService = {
    getCachedSessionIdentity: () => currentIdentity,
    subscribeCachedSessionIdentity: (listener) => {
      identityListeners.add(listener)
      return () => identityListeners.delete(listener)
    },
    getSessionToken: async () => (currentIdentity.userId ? `tok-${currentIdentity.userId}` : null)
  }

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: `unix://${sockPath}`,
      ipcPath: sockPath,
      dataDir: dir,
      hostSecret: 'secret-r5',
      uiToken: 'ui-r5',
      metadata: { version: '0.1.0', pid: 8888 }
    }),
    isLocalPlatform: () => false,
    authService,
    createHostControl: (opts) => new AppServerHostControl(opts),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  assert.equal(await rt.start(), true)
  await rt.setAgentSubsystemEnabled(true)

  // 1. Same-account toggle OFF -> ON must NOT call daemon/stop (preserves open doc subscriptions).
  rpcMethods.length = 0
  await rt.setAgentSubsystemEnabled(false)
  await rt.setAgentSubsystemEnabled(true)
  assert.deepEqual(
    rpcMethods.filter((m) => m === METHOD_DAEMON_STOP),
    [],
    `same-account agent toggle must not call daemon/stop, saw: ${JSON.stringify(rpcMethods)}`
  )

  // 2. prepareSignOut MUST stop both agentSubsystem and lody-client (daemon/stop).
  rpcMethods.length = 0
  await rt.prepareSignOut()
  assert.ok(
    rpcMethods.includes('agentSubsystem/disable'),
    `prepareSignOut must disable agentSubsystem, saw: ${JSON.stringify(rpcMethods)}`
  )
  assert.ok(
    rpcMethods.includes(METHOD_DAEMON_STOP),
    `prepareSignOut must call daemon/stop to clear account-scoped workspace state, saw: ${JSON.stringify(rpcMethods)}`
  )

  // 3. Direct account switch (user-a -> user-b) without prepareSignOut also calls daemon/stop.
  await rt.setAgentSubsystemEnabled(true)
  rpcMethods.length = 0
  const daemonStopped = new Promise((resolve) => {
    onDaemonStop = resolve
  })
  currentIdentity = { userId: 'user-b', generation: 2 }
  for (const listener of identityListeners) listener()
  await daemonStopped
  assert.ok(
    rpcMethods.includes(METHOD_DAEMON_STOP),
    `direct account switch must call daemon/stop, saw: ${JSON.stringify(rpcMethods)}`
  )

  await rt.shutdown('test_done')
})

void test('Round 6 P1-1 & P2: session host/auth-token returns verified userId and cold daemon/start passes cached accountId without waiting on network auth', async (t) => {
  const net = await import('node:net')
  const { runtime } = await loadRuntimeModules()
  const { AppServerHostControl } = await import('./app-server-host-control.ts')
  const {
    APP_PROTOCOL_VERSION,
    JSONRPC_VERSION,
    METHOD_DAEMON_START,
    METHOD_INITIALIZE,
    METHOD_INITIALIZED,
    METHOD_UI_MINT_TOKEN,
    WireFrameReassembler,
    WireFrameStreamDecoder,
    encodeWireFrame,
    encodeWireText,
    splitIntoWireChunks
  } = await import('@lody/shared/app-server-wire')

  const dir = await mkdtemp(join(tmpdir(), 'lody-r6-p1-1-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sockPath = join(dir, 'app-server.sock')

  const daemonStartParams = []
  let nextSeq = 1
  const sockets = new Set()
  const server = net.createServer((sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    const decoder = new WireFrameStreamDecoder()
    const reassembler = new WireFrameReassembler()
    const reply = (id, result) => {
      const body = encodeWireText(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, result }))
      for (const frame of splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: 0,
        ackId: 0,
        payload: body,
        nextSeq: () => nextSeq++
      })) {
        sock.write(encodeWireFrame(frame))
      }
    }
    sock.on('data', (chunk) => {
      for (const frame of decoder.pushChunk(chunk)) {
        const msg = reassembler.push(frame)
        if (!msg || msg.kind !== 'rpc_json') continue
        const req = JSON.parse(new TextDecoder().decode(msg.payload))
        if (req.method === METHOD_INITIALIZE) {
          reply(req.id, {
            protocolVersion: APP_PROTOCOL_VERSION,
            serverName: 'lody-app-server',
            serverVersion: '0.1.0',
            role: 'desktop_host',
            serverInstanceId: 'srv-r6-1',
            connectionEpoch: 1,
            assignedConnectionId: 'conn-r6-1',
            capabilities: ['wire_v1']
          })
        } else if (req.method === METHOD_INITIALIZED) {
          // notification
        } else if (req.method === METHOD_UI_MINT_TOKEN) {
          reply(req.id, { uiToken: 'ui-r6-1', role: 'ui_client' })
        } else if (req.method === METHOD_DAEMON_START) {
          daemonStartParams.push(req.params)
          reply(req.id, { running: true, state: 'running', connectionEpoch: 1, pid: 9001 })
        } else if (req.method === 'agentSubsystem/enable') {
          reply(req.id, { enabled: true, state: 'running', cloudSyncActive: true })
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(sockPath, resolve))
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })

  // 1. Verify plain session host/auth-token carries verified userId across token rotations
  let currentToken = 'sess-a-v1'
  const { createHostRequestHandlers } = await import('./app-server-host-handlers.ts')
  const handlers = createHostRequestHandlers({
    dataDir: dir,
    packaged: false,
    devCustody: true,
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => ''
    },
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'user-a', generation: 1 }),
      getSessionToken: async () => currentToken
    }
  })
  const firstReply = await handlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example'
  })
  assert.deepEqual(firstReply, { token: 'sess-a-v1', userId: 'user-a' })
  currentToken = 'sess-a-v2'
  const rotatedReply = await handlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example'
  })
  assert.deepEqual(rotatedReply, { token: 'sess-a-v2', userId: 'user-a' })

  // 2. Verify cold daemon/start passes Main's already-known accountId without calling getSessionToken()
  let sessionTokenCalls = 0
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: `unix://${sockPath}`,
      ipcPath: sockPath,
      dataDir: dir,
      hostSecret: 'secret-r6-1',
      uiToken: 'ui-r6-1',
      metadata: { version: '0.1.0', pid: 9001 }
    }),
    isLocalPlatform: () => false,
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'user-a', generation: 1 }),
      getSessionToken: async () => {
        sessionTokenCalls += 1
        return await new Promise(() => {})
      }
    },
    createHostControl: (opts) => new AppServerHostControl(opts),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  assert.equal(await rt.start(), true)
  await rt.setAgentSubsystemEnabled(true)
  assert.equal(sessionTokenCalls, 0)
  assert.equal(daemonStartParams.length, 1)
  assert.equal(daemonStartParams[0]?.accountId, 'user-a')
  await rt.shutdown('test_done')
})

void test('Round 7 P0: unverified fallback cookie is never paired with cached userId, never mints/seals a CLI key under A, omits accountId on daemon/start, and keeps local agent running', async (t) => {
  const net = await import('node:net')
  const { readdir } = await import('node:fs/promises')
  const { makeOfflineAuthIdentityCache } = await import('../auth-storage.ts')
  const { runtime } = await loadRuntimeModules()
  const { AppServerHostControl } = await import('./app-server-host-control.ts')
  const {
    APP_PROTOCOL_VERSION,
    JSONRPC_VERSION,
    METHOD_DAEMON_START,
    METHOD_INITIALIZE,
    METHOD_INITIALIZED,
    METHOD_UI_MINT_TOKEN,
    WireFrameReassembler,
    WireFrameStreamDecoder,
    encodeWireFrame,
    encodeWireText,
    splitIntoWireChunks
  } = await import('@lody/shared/app-server-wire')

  const dir = await mkdtemp(join(tmpdir(), 'lody-r7-p0-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sockPath = join(dir, 'app-server.sock')

  // Load real AuthService with mocked offline identity cache + cookie B + 503 getSession.
  const storage = new Map()
  const offlineAuthIdentity = makeOfflineAuthIdentityCache({
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
    delete: (key) => storage.delete(key)
  })
  const authSource = await readFile(new URL('./auth-service.ts', import.meta.url), 'utf8')
  let persistedCookie = 'better-auth.session_token=cookie-b'
  let getSessionCalls = 0
  const { AuthService } = transpileIntoRealm(
    authSource.replaceAll('import.meta.env', '({})'),
    {
      electron: { app: { isPackaged: false }, safeStorage: {}, shell: {} },
      '../auth': {
        offlineAuthIdentity,
        authClient: {
          getCookie: () => persistedCookie,
          getSession: async () => {
            getSessionCalls += 1
            return {
              data: null,
              error: {
                status: 503,
                statusText: 'Service Unavailable',
                message: 'Service Unavailable'
              }
            }
          },
          signOut: async () => {}
        }
      },
      '../posthog-error-reporting': {},
      './desktop-login': {
        DesktopLogin: class {
          cancel() {}
          getState() {
            return { phase: 'idle' }
          }
        }
      },
      '../platform': {
        desktopInstallationProfile: { releaseChannel: 'stable' },
        isLocalPlatform: () => false
      },
      '../app-server-cutover-switch': { localWorkspacesAvailable: () => false },
      '@lody/shared/electron-ipc': {}
    },
    { console: { ...console, warn: () => {} } }
  )

  // Step 1: Renderer bearer is A (in offline identity cache), persisted cookie is B (not in cache).
  offlineAuthIdentity.remember('token-a', 'user-a')
  const authService = new AuthService()
  assert.equal(
    authService.getCachedSessionIdentity({
      fetchOptions: { headers: { Authorization: 'Bearer token-a' } }
    }).userId,
    'user-a'
  )
  // Step 2: Cached identity is still A, while getBootstrapSession hits the mocked 503 and falls back to unverified cookie-b.
  assert.equal(authService.getCachedSessionIdentity().userId, 'user-a')
  const bootstrap = await authService.getBootstrapSession()
  assert.ok(
    getSessionCalls >= 1,
    'getBootstrapSession must actually invoke mocked authClient.getSession'
  )
  assert.equal(bootstrap?.token, 'cookie-b')
  assert.equal(bootstrap?.userId, null)

  // Step 3 & 4: host/auth-token MUST NOT return { token: 'cookie-b', userId: 'user-a' }
  // and MUST NOT mint or seal a CLI key under user-a's slot!
  let mintCalls = 0
  const handlers = createHostRequestHandlers({
    dataDir: dir,
    packaged: false,
    devCustody: true,
    safeStorage: {
      isEncryptionAvailable: () => true,
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8')
    },
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    authService,
    fetchFn: async (url) => {
      if (String(url).endsWith('/api/cli/api-key/create')) {
        mintCalls += 1
        return new Response(
          JSON.stringify({ apiKey: 'lody_cli_from_cookie_b', apiKeyId: 'kid-b' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response('not found', { status: 404 })
    }
  })

  const sessionReply = await handlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example'
  })
  assert.equal(
    sessionReply.userId,
    undefined,
    `unverified fallback cookie must never be paired with cached userId, got ${JSON.stringify(sessionReply)}`
  )
  assert.equal(sessionReply.token, 'cookie-b')

  const cliKeyReply = await handlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(
    cliKeyReply,
    {},
    `must not mint/return CLI key from unverified fallback cookie, got ${JSON.stringify(cliKeyReply)}`
  )
  assert.equal(
    mintCalls,
    0,
    'must not call /api/cli/api-key/create with unverified fallback cookie'
  )
  const sealedFiles = (await readdir(dir, { recursive: true })).filter((f) =>
    String(f).endsWith('.daemon-cred')
  )
  assert.deepEqual(sealedFiles, [], `must not seal any CLI key under A's slot: ${sealedFiles}`)

  // Step 5: Main's daemon/start MUST omit accountId when no verified pair exists,
  // and local agent MUST still start and become running!
  const daemonStartParams = []
  let nextSeq = 1
  const sockets = new Set()
  const server = net.createServer((sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    const decoder = new WireFrameStreamDecoder()
    const reassembler = new WireFrameReassembler()
    const reply = (id, result) => {
      const body = encodeWireText(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, result }))
      for (const frame of splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: 0,
        ackId: 0,
        payload: body,
        nextSeq: () => nextSeq++
      })) {
        sock.write(encodeWireFrame(frame))
      }
    }
    sock.on('data', (chunk) => {
      for (const frame of decoder.pushChunk(chunk)) {
        const msg = reassembler.push(frame)
        if (!msg || msg.kind !== 'rpc_json') continue
        const req = JSON.parse(new TextDecoder().decode(msg.payload))
        if (req.method === METHOD_INITIALIZE) {
          reply(req.id, {
            protocolVersion: APP_PROTOCOL_VERSION,
            serverName: 'lody-app-server',
            serverVersion: '0.1.0',
            role: 'desktop_host',
            serverInstanceId: 'srv-r7-p0',
            connectionEpoch: 1,
            assignedConnectionId: 'conn-r7-p0',
            capabilities: ['wire_v1']
          })
        } else if (req.method === METHOD_INITIALIZED) {
          // notification
        } else if (req.method === METHOD_UI_MINT_TOKEN) {
          reply(req.id, { uiToken: 'ui-r7-p0', role: 'ui_client' })
        } else if (req.method === METHOD_DAEMON_START) {
          daemonStartParams.push(req.params)
          reply(req.id, { running: true, state: 'running', connectionEpoch: 1, pid: 9070 })
        } else if (req.method === 'agentSubsystem/enable') {
          reply(req.id, { enabled: true, state: 'running', cloudSyncActive: false })
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(sockPath, resolve))
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: `unix://${sockPath}`,
      ipcPath: sockPath,
      dataDir: dir,
      hostSecret: 'secret-r7-p0',
      uiToken: 'ui-r7-p0',
      metadata: { version: '0.1.0', pid: 9070 }
    }),
    isLocalPlatform: () => false,
    authService,
    createHostControl: (opts) => new AppServerHostControl(opts),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  assert.equal(await rt.start(), true)
  await rt.setAgentSubsystemEnabled(true)
  assert.equal(daemonStartParams.length, 1)
  assert.equal(
    daemonStartParams[0]?.accountId,
    undefined,
    `daemon/start must omit accountId when owner is unverified, got ${JSON.stringify(daemonStartParams[0])}`
  )
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'running'
  )
  await rt.shutdown('test_done')
})

void test('BUG-020: LODY_DESKTOP_APP_SERVER=1 handles Set-Better-Auth-Cookie-only servers and migrates legacy better-auth_cookie', async (t) => {
  const { createDesktopAuthFetch } = await import('../auth-fetch.ts')
  const {
    ELECTRON_AUTH_COOKIE_KEY,
    LEGACY_CROSS_DOMAIN_COOKIE_KEY,
    LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY,
    backupAuthStorageFile,
    createElectronAuthStorageWithLegacyMigration,
    createRecoveringAuthStorage,
    makeOfflineAuthIdentityCache
  } = await import('../auth-storage.ts')
  const electronIpc = await import('@lody/shared/electron-ipc')

  const authSource = await readFile(new URL('./auth-service.ts', import.meta.url), 'utf8')
  const PREFIX = 'synthetic-cipher-v1:'
  const cipher = {
    isReady: () => true,
    isEncryptionAvailable: () => true,
    encryptString: (plainText) => Buffer.from(`${PREFIX}${plainText}`, 'utf8'),
    decryptString: (encrypted) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith(PREFIX)) throw new Error('Error while decrypting the ciphertext')
      return text.slice(PREFIX.length)
    }
  }

  function createAuthHarness(dir) {
    let now = Date.now()
    let expiresAt
    const conf = new Conf({ cwd: dir, projectName: 'lody-bug020-test' })
    const offlineAuthIdentity = makeOfflineAuthIdentityCache({
      get: (key) => conf.get(key, null),
      set: (key, value) => conf.set(key, value),
      delete: (key) => conf.delete(key)
    })
    const backend = {
      path: join(dir, 'config.json'),
      get: (key) => conf.get(key, null),
      set: (key, value) => conf.set(key, value),
      delete: (key) => conf.delete(key)
    }
    const recovering = createRecoveringAuthStorage(backend, {
      encryptedKeys: [ELECTRON_AUTH_COOKIE_KEY, 'better-auth.local_cache'],
      cipher,
      backup: (path) => backupAuthStorageFile(path),
      onRecovered: () => {}
    })
    const storage = createElectronAuthStorageWithLegacyMigration(recovering, backend, {
      cipher,
      matchesOfflineIdentity: (token) => offlineAuthIdentity.read(token) !== null
    })
    const readCookieJar = () => {
      const encrypted = storage.getItem(ELECTRON_AUTH_COOKIE_KEY)
      if (!encrypted) return {}
      try {
        return JSON.parse(cipher.decryptString(Buffer.from(encrypted, 'base64')))
      } catch {
        return {}
      }
    }
    const writeCookieJar = (jar) => {
      storage.setItem(
        ELECTRON_AUTH_COOKIE_KEY,
        cipher.encryptString(JSON.stringify(jar)).toString('base64')
      )
    }
    const formatCookieHeader = (jar) =>
      Object.entries(jar)
        .filter(([, entry]) => !entry.expires || Date.parse(entry.expires) > Date.now())
        .map(([name, entry]) => `${name}=${encodeURIComponent(entry.value)}`)
        .join('; ')

    const requests = []
    let activeToken = null
    const sessionUser = { id: 'user-bug020', email: 'bug020@example.test', name: 'Bug020' }
    const serverFetch = async (input, init) => {
      const request = new Request(input, init)
      const method = request.method.toUpperCase()
      const pathname = new URL(request.url).pathname
      const rawCookie = request.headers.get('cookie') ?? ''
      const crossDomainCookie = request.headers.get('better-auth-cookie') ?? ''
      const authHeader = request.headers.get('authorization') ?? ''
      requests.push({
        method,
        pathname,
        hasCookie: request.headers.has('cookie'),
        hasBetterAuthCookie: request.headers.has('better-auth-cookie'),
        cookie: rawCookie,
        crossDomainCookie,
        authorization: authHeader
      })
      if (
        pathname.startsWith('/api/auth/') &&
        method !== 'GET' &&
        method !== 'HEAD' &&
        method !== 'OPTIONS' &&
        rawCookie.trim().length > 0
      ) {
        return Response.json(
          { code: 'MISSING_OR_NULL_ORIGIN', message: 'Missing or null origin' },
          { status: 403 }
        )
      }
      if (pathname === '/api/auth/sign-in/email' && method === 'POST') {
        activeToken = 'tok-bug020-live'
        return Response.json(
          {
            token: activeToken,
            user: sessionUser,
            session: { token: activeToken, userId: sessionUser.id }
          },
          {
            status: 200,
            headers: {
              'Set-Better-Auth-Cookie': `better-auth.session_token=${activeToken}; Path=/; HttpOnly; Max-Age=3600`
            }
          }
        )
      }
      if (pathname === '/api/auth/get-session') {
        const matched =
          activeToken &&
          (crossDomainCookie.includes(`better-auth.session_token=${activeToken}`) ||
            authHeader === `Bearer ${activeToken}`)
        if (!matched) {
          return Response.json(null, { status: 200 })
        }
        return Response.json(
          { user: sessionUser, session: { token: activeToken, userId: sessionUser.id, expiresAt } },
          { status: 200 }
        )
      }
      if (pathname === '/api/auth/update-user' && method === 'POST') {
        const matched =
          activeToken &&
          (crossDomainCookie.includes(`better-auth.session_token=${activeToken}`) ||
            authHeader === `Bearer ${activeToken}`)
        if (!matched) {
          return Response.json({ code: 'UNAUTHORIZED', message: 'Not signed in' }, { status: 401 })
        }
        const body = await request.json()
        return Response.json(
          { status: true, user: { ...sessionUser, name: body.name } },
          { status: 200 }
        )
      }
      if (pathname === '/api/auth/sign-out' && method === 'POST') {
        if (activeToken && crossDomainCookie.includes(`better-auth.session_token=${activeToken}`)) {
          activeToken = null
        }
        return Response.json(
          { success: true },
          {
            status: 200,
            headers: {
              'Set-Better-Auth-Cookie': 'better-auth.session_token=; Path=/; HttpOnly; Max-Age=0'
            }
          }
        )
      }
      return Response.json({ error: 'not found' }, { status: 404 })
    }

    const authClient = createAuthClient({
      baseURL: 'https://auth.lody.example',
      fetchOptions: {
        customFetchImpl: createDesktopAuthFetch({
          whenReady: async () => undefined,
          fetch: serverFetch
        }),
        plugins: [
          {
            id: 'lody-legacy-auth-cleanup',
            name: 'Lody legacy auth cleanup',
            init(url, options) {
              if (url.endsWith('/sign-out')) {
                conf.delete(LEGACY_CROSS_DOMAIN_COOKIE_KEY)
                conf.delete(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY)
              }
              return { url, options }
            }
          }
        ]
      },
      plugins: [
        {
          id: 'electron',
          fetchPlugins: [
            {
              id: 'electron',
              name: 'Electron',
              async init(url, options) {
                options ||= {}
                options.credentials = 'omit'
                options.headers = {
                  ...options.headers,
                  cookie: formatCookieHeader(readCookieJar())
                }
                if (url.endsWith('/sign-out')) writeCookieJar({})
                return { url, options }
              },
              hooks: {
                async onSuccess(context) {
                  const setCookie = context.response.headers.get('set-cookie')
                  if (setCookie) {
                    const nextJar = { ...readCookieJar() }
                    parseSetCookieHeader(setCookie).forEach((attrs, name) => {
                      const maxAge = attrs['max-age']
                      const expiresAt = attrs.expires
                      const expires = maxAge
                        ? new Date(Date.now() + Number(maxAge) * 1000).toISOString()
                        : expiresAt
                          ? new Date(String(expiresAt)).toISOString()
                          : null
                      nextJar[name] = { value: attrs.value, expires }
                    })
                    writeCookieJar(nextJar)
                  }
                  if (context.request.url.toString().includes('/sign-out')) writeCookieJar({})
                }
              }
            }
          ],
          getActions: () => ({
            getCookie: () => formatCookieHeader(readCookieJar())
          })
        }
      ]
    })

    const { AuthService } = transpileIntoRealm(
      authSource.replaceAll('import.meta.env', '({})'),
      {
        electron: { app: { isPackaged: false }, safeStorage: cipher, shell: {} },
        '../auth': { offlineAuthIdentity, authClient },
        '../posthog-error-reporting': {},
        './desktop-login': {
          DesktopLogin: class {
            cancel() {}
            publishAuthenticated() {}
            getState() {
              return { phase: 'idle' }
            }
          }
        },
        '../platform': {
          desktopInstallationProfile: { releaseChannel: 'stable' },
          isLocalPlatform: () => false
        },
        '../app-server-cutover-switch': { localWorkspacesAvailable: () => true },
        '@lody/shared/electron-ipc': {
          ElectronAuthCallbackSessionSchema: electronIpc.ElectronAuthCallbackSessionSchema,
          isDevEmailPasswordLoginEnabled: () => true
        }
      },
      {
        console: { ...console, warn: () => {} },
        Date: class extends Date {
          static now() {
            return now
          }
        }
      }
    )
    const authService = new AuthService()
    const handlers = createHostRequestHandlers({
      dataDir: dir,
      packaged: false,
      devCustody: true,
      safeStorage: cipher,
      authSiteOrigin: 'https://auth.lody.example',
      controlApiOrigin: 'https://convex.lody.example',
      authService
    })
    return {
      conf,
      offlineAuthIdentity,
      authService,
      handlers,
      requests,
      advance(ms) {
        now += ms
      },
      expireIn(ms) {
        expiresAt = new Date(now + ms).toISOString()
      },
      setCookie(value) {
        writeCookieJar(value ? { 'better-auth.session_token': { value } } : {})
      },
      setActiveToken: (token) => {
        activeToken = token
      },
      sessionUser
    }
  }

  // Scenario 1: Fresh sign-in against Set-Better-Auth-Cookie-only server.
  const freshDir = await mkdtemp(join(tmpdir(), 'lody-bug020-fresh-'))
  t.after(() => rm(freshDir, { recursive: true, force: true }))
  const fresh = createAuthHarness(freshDir)

  assert.deepEqual({ ...(await fresh.authService.getSession()) }, { data: null, error: null })
  assert.deepEqual(
    await fresh.handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example'
    }),
    {}
  )
  assert.equal(fresh.requests.length, 0, 'signed-out local workspace mode must make 0 requests')

  const observed = []
  fresh.authService.subscribeCachedSessionIdentity(() => {
    const next = fresh.authService.getCachedSessionIdentity()
    const prev = observed.at(-1)
    if (!prev || prev.userId !== next.userId || prev.generation !== next.generation) {
      observed.push({ userId: next.userId, generation: next.generation })
    }
  })

  await fresh.authService.signInWithDevEmailPassword({
    email: fresh.sessionUser.email,
    password: 'synthetic-password',
    rememberMe: true
  })
  const signInReq = fresh.requests.find((r) => r.pathname === '/api/auth/sign-in/email')
  assert.ok(signInReq)
  assert.equal(signInReq.hasCookie, false)
  assert.equal(signInReq.hasBetterAuthCookie, false)
  assert.equal(typeof fresh.conf.get(ELECTRON_AUTH_COOKIE_KEY, null), 'string')
  assert.equal(fresh.conf.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
  assert.deepEqual(
    await fresh.handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example'
    }),
    { token: 'tok-bug020-live', userId: fresh.sessionUser.id }
  )
  const getSessionReq = fresh.requests.find((r) => r.pathname === '/api/auth/get-session')
  assert.ok(getSessionReq)
  assert.equal(getSessionReq.hasCookie, false)
  assert.equal(getSessionReq.hasBetterAuthCookie, true)
  assert.equal(observed.length, 1)
  assert.equal(observed[0].userId, fresh.sessionUser.id)

  const hostSession = (harness, forceRefresh = false) =>
    harness.handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://convex.lody.example',
      forceRefresh
    })
  // Sequential workspace, directory and body reads share one cookie verification.
  const signedIn = { token: 'tok-bug020-live', userId: fresh.sessionUser.id }
  fresh.requests.length = 0
  for (let i = 0; i < 20; i++) assert.deepEqual(await hostSession(fresh), signedIn)
  assert.equal(fresh.requests.length, 0)
  fresh.advance(4_999)
  assert.deepEqual(await hostSession(fresh), signedIn)
  assert.equal(fresh.requests.length, 0)
  fresh.advance(1)
  assert.deepEqual(await hostSession(fresh), signedIn)
  assert.deepEqual(
    fresh.requests.map((r) => r.pathname),
    ['/api/auth/get-session']
  )
  fresh.requests.length = 0
  assert.deepEqual(await hostSession(fresh, true), signedIn)
  assert.deepEqual(
    fresh.requests.map((r) => r.pathname),
    ['/api/auth/get-session']
  )

  const updateRes = await fresh.authService.updateUser({ name: 'Bug020 Updated' })
  assert.equal(updateRes.error, null)
  assert.equal(updateRes.data?.user?.name, 'Bug020 Updated')
  const updateReq = fresh.requests.find(
    (r) => r.method === 'POST' && r.pathname === '/api/auth/update-user'
  )
  assert.ok(updateReq)
  assert.equal(updateReq.hasCookie, false)
  assert.equal(updateReq.hasBetterAuthCookie, true)

  await fresh.authService.signOut()
  const signOutReq = fresh.requests.find(
    (r) => r.method === 'POST' && r.pathname === '/api/auth/sign-out'
  )
  assert.ok(signOutReq)
  assert.equal(signOutReq.hasCookie, false)
  assert.equal(signOutReq.hasBetterAuthCookie, true)
  // Server session must actually have been revoked on sign-out.
  const revokedCheck = await fresh.authService.getSession({
    fetchOptions: { headers: { Authorization: 'Bearer tok-bug020-live' } }
  })
  assert.equal(revokedCheck.data, null)
  fresh.requests.length = 0
  assert.deepEqual({ ...(await fresh.authService.getSession()) }, { data: null, error: null })
  assert.deepEqual(
    await fresh.handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example'
    }),
    {}
  )
  assert.equal(fresh.requests.length, 0, 'signed-out state after signOut must make 0 requests')

  // Scenario 2: Legacy TS -> Rust upgrade with plaintext better-auth_cookie only.
  const upgradeDir = await mkdtemp(join(tmpdir(), 'lody-bug020-upgrade-'))
  t.after(() => rm(upgradeDir, { recursive: true, force: true }))
  const seedConf = new Conf({ cwd: upgradeDir, projectName: 'lody-bug020-test' })
  const legacyToken = 'tok-bug020-legacy'
  seedConf.set(
    LEGACY_CROSS_DOMAIN_COOKIE_KEY,
    JSON.stringify({
      'better-auth.session_token': {
        value: legacyToken,
        expires: new Date(Date.now() + 3_600_000).toISOString()
      }
    })
  )
  seedConf.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')
  const seedOffline = makeOfflineAuthIdentityCache({
    get: (key) => seedConf.get(key, null),
    set: (key, value) => seedConf.set(key, value),
    delete: (key) => seedConf.delete(key)
  })
  seedOffline.remember(legacyToken, 'user-bug020')

  const upgraded = createAuthHarness(upgradeDir)
  upgraded.setActiveToken(legacyToken)
  assert.deepEqual(
    { ...upgraded.authService.getCachedSessionIdentity() },
    {
      userId: 'user-bug020',
      generation: 0,
      source: 'offline'
    }
  )
  assert.deepEqual(
    await upgraded.handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example'
    }),
    { token: legacyToken, userId: 'user-bug020' }
  )
  const rawConfig = JSON.parse(await readFile(join(upgradeDir, 'config.json'), 'utf8'))
  assert.equal(typeof rawConfig['better-auth']?.cookie, 'string')
  assert.equal(rawConfig[LEGACY_CROSS_DOMAIN_COOKIE_KEY], undefined)
  assert.equal(rawConfig[LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY], undefined)

  // A signed cookie may differ from the session token. Only the exact verified
  // cookie can reuse that answer, including its user id and expiration.
  upgraded.setCookie('rotated-other.signature')
  upgraded.setActiveToken('rotated')
  const rotated = { token: 'rotated', userId: upgraded.sessionUser.id }
  // Simulate a response for a different session. The next host lookup must
  // check again, even if the cookie jar has not changed in the meantime.
  assert.deepEqual(await hostSession(upgraded), rotated)
  upgraded.setActiveToken(null)
  assert.deepEqual(await hostSession(upgraded), { token: 'rotated-other.signature' })

  upgraded.setActiveToken('rotated')
  upgraded.setCookie('rotated.signature')
  upgraded.expireIn(100)
  assert.deepEqual(await hostSession(upgraded), rotated)
  upgraded.requests.length = 0
  assert.deepEqual(await hostSession(upgraded), rotated)
  assert.equal(upgraded.requests.length, 0)
  upgraded.advance(100)
  upgraded.setActiveToken(null)
  assert.deepEqual(await hostSession(upgraded), { token: 'rotated.signature' })
  assert.equal(upgraded.authService.getCachedSessionIdentity().userId, null)
  upgraded.setActiveToken('rotated')
  upgraded.expireIn(60_000)
  assert.deepEqual(await hostSession(upgraded), rotated)
  upgraded.setActiveToken(null)
  assert.deepEqual(await hostSession(upgraded, true), { token: 'rotated.signature' })
  assert.deepEqual(await hostSession(upgraded), { token: 'rotated.signature' })
  upgraded.setCookie(null)
  assert.deepEqual(await hostSession(upgraded), {})
})

void test('E2EE-PR1 P1-2: workspace client starts via daemon/start independently of local-agent auto-start on cold start, sign-out/sign-in, and account switch', async () => {
  const { runtime } = await loadRuntimeModules()
  const hostCalls = []
  let activeAccount = { userId: 'user-a', generation: 1 }
  const identityListeners = new Set()
  const authService = {
    getCachedSessionIdentity: () => activeAccount,
    getVerifiedSessionAccountId: () => activeAccount.userId,
    subscribeCachedSessionIdentity: (listener) => {
      identityListeners.add(listener)
      return () => identityListeners.delete(listener)
    }
  }
  const emitIdentity = (next) => {
    activeAccount = next
    for (const listener of identityListeners) listener()
  }

  let autoStartEnabled = false
  let onAgentEnable = null
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    isLocalPlatform: () => false,
    authService,
    getLocalAgentAutoStartEnabled: () => autoStartEnabled,
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-p1-2-test.sock',
      ipcPath: '/tmp/lody-p1-2-test.sock',
      dataDir: '/tmp/lody-p1-2-data',
      hostSecret: 'secret-p1-2',
      uiToken: 'ui-p1-2',
      metadata: { version: '0.1.0', pid: 4242 }
    }),
    createHostControl: () => ({
      isConnected: true,
      isPreempted: false,
      connect: async () => ({
        protocolVersion: 1,
        serverVersion: '0.1.0',
        serverInstanceId: 'srv-p1-2',
        assignedConnectionId: 'conn-p1-2',
        connectionEpoch: 1
      }),
      mintUiToken: async () => ({ uiToken: 'ui-p1-2' }),
      startDaemon: async (params = {}) => {
        hostCalls.push({ op: 'daemon/start', params })
        return { running: true, state: 'running', pid: 4242, connectionEpoch: 1 }
      },
      stopDaemon: async (params = {}) => {
        hostCalls.push({ op: 'daemon/stop', params })
        return { stopped: true }
      },
      agentSubsystem: {
        setEnabled: async (enabled, params = {}) => {
          hostCalls.push({ op: enabled ? 'agent/enable' : 'agent/disable', params })
          if (enabled) onAgentEnable?.(params)
          return enabled
            ? { running: true, state: 'running', pid: 4242, cloudSyncActive: true }
            : { stopped: true }
        },
        status: async () => ({ running: false, state: 'stopped', cloudSyncActive: false })
      },
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  // 1. Cold start with auto-start OFF: ensureWorkspaceClientStarted() + setAgentSubsystemEnabled(false)
  //    (same sequence as application.ts boot) starts workspace client (daemon/start) while keeping
  //    the local agent stopped.
  assert.equal(await rt.start(), true)
  await rt.ensureWorkspaceClientStarted()
  await rt.setAgentSubsystemEnabled(false)
  assert.ok(
    hostCalls.some((c) => c.op === 'daemon/start' && c.params?.accountId === 'user-a'),
    `cold start with auto-start off must still call daemon/start for workspace access, got ${JSON.stringify(hostCalls)}`
  )
  assert.equal(
    hostCalls.some((c) => c.op === 'agent/enable'),
    false,
    'local agent must stay disabled when auto-start is off'
  )
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: false, preventSleepEnabled: false }).phase,
    'stopped'
  )

  // 2. Sign-out -> sign-in with auto-start OFF must stop old client, then restart workspace client
  //    for the signed-in account without enabling the local agent.
  hostCalls.length = 0
  await rt.prepareSignOut()
  emitIdentity({ userId: null, generation: 2 })
  assert.ok(hostCalls.some((c) => c.op === 'daemon/stop'))

  hostCalls.length = 0
  emitIdentity({ userId: 'user-b', generation: 3 })
  await rt.onAuthenticated({
    restartAutoStart: async () => {},
    getCliAutoStartEnabled: () => autoStartEnabled
  })
  assert.ok(
    hostCalls.some((c) => c.op === 'daemon/start' && c.params?.accountId === 'user-b'),
    `sign-in with auto-start off must restart workspace client via daemon/start for user-b, got ${JSON.stringify(hostCalls)}`
  )
  assert.equal(
    hostCalls.some((c) => c.op === 'agent/enable'),
    false,
    'sign-in with auto-start off must not enable local agent'
  )
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: false, preventSleepEnabled: false }).phase,
    'stopped'
  )

  // 3. Cold start before session resolution: an identity transition before initialization
  //    must not start anything prematurely; once initializeWorkspaceAndAgent has started
  //    unauthenticated (userId === null), resolving the account via getSession re-authenticates
  //    through disable -> daemon/stop -> enable with the resolved accountId.
  await rt.shutdown('reset_for_cold_auth')
  activeAccount = { userId: null, generation: 0 }
  autoStartEnabled = true
  hostCalls.length = 0
  assert.equal(await rt.start(), true)
  emitIdentity({ userId: 'user-early', generation: 1 })
  assert.deepEqual(hostCalls, [], 'must not start client before initializeWorkspaceAndAgent')

  await rt.shutdown('reset_for_cold_auth_after_init')
  activeAccount = { userId: null, generation: 0 }
  hostCalls.length = 0
  assert.equal(await rt.start(), true)
  await rt.initializeWorkspaceAndAgent(() => true)
  assert.equal(hostCalls.at(-1)?.op, 'agent/enable')
  assert.equal(hostCalls.at(-1)?.params?.accountId, undefined)

  hostCalls.length = 0
  const recoveredEnable = new Promise((resolve) => {
    onAgentEnable = (params) => {
      if (params?.accountId === 'user-recovered') resolve()
    }
  })
  emitIdentity({ userId: 'user-recovered', generation: 1 })
  await recoveredEnable
  onAgentEnable = null
  assert.deepEqual(
    hostCalls.map((c) => c.op),
    ['agent/disable', 'daemon/stop', 'agent/enable']
  )
  assert.equal(hostCalls.at(-1)?.params?.accountId, 'user-recovered')

  await rt.shutdown('test_done')
})

void test('E2EE-PR 2: agentSubsystem connectedWorkspaces propagates into cli.getState().runtime.connectedWorkspaces', async () => {
  const { runtime } = await loadRuntimeModules()
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment'
    }),
    isLocalPlatform: () => false,
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-e2ee-pr2-connected-ws.sock',
      ipcPath: '/tmp/lody-e2ee-pr2-connected-ws.sock',
      dataDir: '/tmp/lody-e2ee-pr2-connected-ws-data',
      hostSecret: 'secret-e2ee-pr2',
      uiToken: 'ui-e2ee-pr2',
      metadata: { version: '0.1.0', pid: 7777 }
    }),
    createHostControl: () => ({
      isConnected: true,
      isPreempted: false,
      connect: async () => ({
        protocolVersion: 1,
        serverVersion: '0.1.0',
        serverInstanceId: 'srv-e2ee-pr2',
        assignedConnectionId: 'conn-e2ee-pr2',
        connectionEpoch: 1
      }),
      mintUiToken: async () => ({ uiToken: 'ui-e2ee-pr2' }),
      startDaemon: async () => ({ running: true, state: 'running', pid: 7777, connectionEpoch: 1 }),
      stopDaemon: async () => ({ stopped: true }),
      agentSubsystem: {
        setEnabled: async (enabled) =>
          enabled
            ? {
                running: true,
                state: 'running',
                pid: 7777,
                machineId: 'machine-e2ee-1',
                cloudSyncActive: true,
                connectedWorkspaces: [{ id: 'ws-e2ee-paired', name: 'ws-e2ee-paired' }]
              }
            : { stopped: true, connectedWorkspaces: [] },
        status: async () => ({
          running: true,
          state: 'running',
          pid: 7777,
          machineId: 'machine-e2ee-1',
          cloudSyncActive: true,
          connectedWorkspaces: [{ id: 'ws-e2ee-paired', name: 'ws-e2ee-paired' }]
        })
      },
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    await rt.setAgentSubsystemEnabled(true)
    const cliState = rt.getAgentSubsystemCliState({
      localAgentEnabled: true,
      preventSleepEnabled: false
    })
    assert.equal(cliState.phase, 'running')
    assert.deepEqual(JSON.parse(JSON.stringify(cliState.runtime?.connectedWorkspaces)), [
      {
        id: 'ws-e2ee-paired',
        name: 'ws-e2ee-paired',
        slug: null,
        role: 'member',
        backendConnection: 'connected'
      }
    ])
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('E2EE-PR 2: logout invalidates access fence without reissuing ports and re-login reissues ports at the new accountEpoch', async () => {
  const { runtime } = await loadRuntimeModules()
  let activeAccount = { userId: 'user-a', generation: 1 }
  const identityListeners = new Set()
  const authService = {
    getCachedSessionIdentity: () => activeAccount,
    getVerifiedSessionAccountId: () => activeAccount.userId,
    subscribeCachedSessionIdentity: (listener) => {
      identityListeners.add(listener)
      return () => identityListeners.delete(listener)
    }
  }
  const emitIdentity = (next) => {
    activeAccount = next
    for (const listener of identityListeners) listener()
  }

  const fenceUpdates = []
  const reissuedScopes = []
  const rt = new runtime.AppServerRuntime({
    isLocalPlatform: () => false,
    authService,
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'env'
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      ipcPath: '/tmp/lody-reissue.sock',
      dataDir: '/tmp/lody-reissue',
      hostSecret: 'host-secret-reissue',
      uiToken: 'ui-tok-reissue'
    }),
    createHostControl: () => ({
      connect: async () => ({ serverInstanceId: 'srv-reissue', connectionEpoch: 1 }),
      mintUiToken: async () => ({ uiToken: 'ui-tok-reissue' }),
      startDaemon: async () => ({ running: true, pid: 8888 }),
      stopDaemon: async () => ({ stopped: true }),
      agentSubsystem: {
        setEnabled: async (enabled) => (enabled ? { running: true, pid: 8888 } : { stopped: true }),
        status: async () => ({ running: true, pid: 8888 })
      },
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: (accountEpoch, workspaceEpoch, reason) => {
        fenceUpdates.push({ accountEpoch, workspaceEpoch, reason })
      },
      reissueActiveWindowPorts: async (resolveScope) => {
        const scope = await resolveScope({})
        reissuedScopes.push(JSON.parse(JSON.stringify(scope)))
        return 1
      },
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    emitIdentity({ userId: null, generation: 2 })
    assert.deepEqual(fenceUpdates, [
      { accountEpoch: 2, workspaceEpoch: 1, reason: 'account_signed_out' }
    ])
    assert.equal(reissuedScopes.length, 0, 'sign-out must not reissue ports')

    emitIdentity({ userId: 'user-a', generation: 3 })
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(fenceUpdates[1], {
      accountEpoch: 3,
      workspaceEpoch: 1,
      reason: 'account_switched'
    })
    assert.equal(reissuedScopes.length, 1, 're-login must reissue ports at the new accountEpoch')
    assert.deepEqual(reissuedScopes[0], {
      accountId: 'user-a',
      workspaceIds: ['*'],
      accountEpoch: 3,
      workspaceEpoch: 1
    })
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('AppServerRuntime: sign-out reissues local-only window ports when local workspaces are available', async () => {
  const { runtime } = await loadRuntimeModules({ localWorkspacesAvailable: () => true })
  let activeAccount = { userId: 'user-a', generation: 1 }
  const identityListeners = new Set()
  const authService = {
    getCachedSessionIdentity: () => activeAccount,
    subscribeCachedSessionIdentity: (listener) => {
      identityListeners.add(listener)
      return () => identityListeners.delete(listener)
    }
  }
  const reissuedScopes = []
  const rt = new runtime.AppServerRuntime({
    isLocalPlatform: () => false,
    authService,
    getCutoverSwitch: () => ({ enabled: true, source: 'setting' }),
    discoverEndpoint: () => ({
      status: 'ready',
      ipcPath: '/tmp/lody-reissue-local.sock',
      dataDir: '/tmp/lody-reissue-local',
      hostSecret: 'host-secret-reissue-local',
      uiToken: 'ui-tok-reissue-local'
    }),
    createHostControl: () => ({
      connect: async () => ({ serverInstanceId: 'srv-reissue-local', connectionEpoch: 1 }),
      mintUiToken: async () => ({ uiToken: 'ui-tok-reissue-local' }),
      startDaemon: async () => ({ running: true, pid: 8889 }),
      stopDaemon: async () => ({ stopped: true }),
      agentSubsystem: {
        setEnabled: async (enabled) => (enabled ? { running: true, pid: 8889 } : { stopped: true }),
        status: async () => ({ running: true, pid: 8889 })
      },
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async (resolveScope) => {
        const scope = await resolveScope({})
        reissuedScopes.push(JSON.parse(JSON.stringify(scope)))
        return 1
      },
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    activeAccount = { userId: null, generation: 2 }
    for (const listener of identityListeners) listener()
    await new Promise((r) => setImmediate(r))
    assert.equal(
      reissuedScopes.length,
      1,
      'sign-out with local workspaces available must reissue ports at the bumped accountEpoch'
    )
    assert.deepEqual(reissuedScopes[0], {
      accountId: 'unauthenticated',
      workspaceIds: ['lw_*'],
      accountEpoch: 2,
      workspaceEpoch: 1
    })
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('AppServerRuntime: finishSignOut restores local agent after automatic expiry + prepareSignOut without double-starting', async () => {
  const { runtime } = await loadRuntimeModules({ localWorkspacesAvailable: () => true })
  let activeAccount = { userId: 'user-a', generation: 1 }
  const identityListeners = new Set()
  const authService = {
    getCachedSessionIdentity: () => activeAccount,
    subscribeCachedSessionIdentity: (listener) => {
      identityListeners.add(listener)
      return () => identityListeners.delete(listener)
    }
  }
  const agentToggleCalls = []
  const rt = new runtime.AppServerRuntime({
    isLocalPlatform: () => false,
    authService,
    getLocalAgentAutoStartEnabled: () => true,
    getCutoverSwitch: () => ({ enabled: true, source: 'setting' }),
    discoverEndpoint: () => ({
      status: 'ready',
      ipcPath: '/tmp/lody-finish-signout.sock',
      dataDir: '/tmp/lody-finish-signout',
      hostSecret: 'host-secret-finish-signout',
      uiToken: 'ui-tok-finish-signout'
    }),
    createHostControl: () => ({
      connect: async () => ({ serverInstanceId: 'srv-finish-signout', connectionEpoch: 1 }),
      mintUiToken: async () => ({ uiToken: 'ui-tok-finish-signout' }),
      startDaemon: async () => ({ running: true, pid: 8890 }),
      stopDaemon: async () => ({ stopped: true }),
      agentSubsystem: {
        setEnabled: async (enabled, opts) => {
          agentToggleCalls.push({ enabled, accountId: opts?.accountId ?? null })
          return enabled ? { running: true, pid: 8890 } : { stopped: true }
        },
        status: async () => ({ running: true, pid: 8890 })
      },
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => 1,
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    await rt.initializeWorkspaceAndAgent(() => true)
    // 1. Session expires in main: user-a -> null transitions embedded agent to local mode.
    activeAccount = { userId: null, generation: 2 }
    for (const listener of identityListeners) listener()
    await rt.finishSignOut()
    // finishSignOut is a no-op when local mode is already active.
    assert.equal(
      agentToggleCalls.filter((c) => c.enabled && c.accountId === null).length,
      1,
      'finishSignOut must not double-start an already-running local agent'
    )

    // 2. Renderer follows up with signOut(): prepareSignOut stops local agent, authService.signOut
    //    sees null -> null (no identity edge), and finishSignOut restores the local agent.
    await rt.prepareSignOut()
    assert.equal(
      rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: false }).phase,
      'stopped'
    )
    await rt.finishSignOut()
    assert.equal(
      rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: false }).phase,
      'running'
    )
    assert.equal(
      agentToggleCalls.filter((c) => c.enabled && c.accountId === null).length,
      2,
      'finishSignOut must restore local agent after prepareSignOut when identity was already null'
    )
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('AppServerRuntime captures output backlog and exposes/resets incompatible E2EE workspaces', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const { extractIncompatibleE2eeWorkspaces } =
    await import('../../shared/rust-e2ee-incompatibility.ts')
  let incompatible = [
    {
      workspaceId: 'ws-incompat-1',
      state: 'local_data_incompatible',
      detail: 'rust_store_mismatch',
      accountHashPrefix: 'abcd1234'
    }
  ]
  const resetCalls = []
  let running = true
  let spawnedOnce = false
  const readyDiscovery = {
    status: 'ready',
    endpoint: '/tmp/test-app-server.sock',
    ipcPath: '/tmp/test-app-server.sock',
    transport: 'unix',
    uiToken: 'ui-tok',
    hostSecret: 'sec',
    dataDir: '/tmp/test-app-server-data',
    metadata: { pid: 4242, version: '0.1.0' }
  }
  const runtime = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'env'
    }),
    discoverEndpoint: () =>
      spawnedOnce
        ? readyDiscovery
        : { status: 'absent', reason: 'not_running', dataDir: '/tmp/test-app-server-data' },
    waitForServerReady: async () => readyDiscovery,
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.1.0',
    spawnAppServer: async ({ onOutput }) => {
      spawnedOnce = true
      onOutput?.({ runId: 'run-1', stream: 'stdout', chunk: 'app-server boot line\n' })
      onOutput?.({ runId: 'run-1', stream: 'stderr', chunk: 'app-server warn line\n' })
      return { hostSecret: 'sec', pid: 4242, stop: async () => {} }
    },
    createHostControl: () => ({
      isConnected: true,
      isPreempted: false,
      connect: async () => ({
        serverInstanceId: 'srv-a3',
        assignedConnectionId: 'conn-a3',
        connectionEpoch: 1
      }),
      startDaemon: async () => ({ running: true }),
      stopDaemon: async () => ({ stopped: true }),
      mintUiToken: async () => ({ uiToken: 'ui-tok-minted' }),
      agentSubsystem: {
        setEnabled: async (enabled) => {
          running = enabled
          return enabled
            ? {
                running: true,
                pid: 4242,
                machineId: 'machine-a3',
                cloudSyncActive: true,
                connectedWorkspaces: []
              }
            : { running: false }
        },
        status: async () =>
          running
            ? {
                running: true,
                pid: 4242,
                machineId: 'machine-a3',
                cloudSyncActive: true,
                connectedWorkspaces: []
              }
            : { running: false }
      },
      shutdownServer: async () => ({ accepted: true }),
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => 0,
      shutdown: async () => {},
      createShutdownResource: () => ({ name: 'test', close: async () => {} })
    }),
    registerPortBroker: () => () => {},
    probeDaemonState: async () => ({
      schemaVersion: 1,
      phase: 'running',
      startupStage: 'ready',
      connectivity: 'online',
      machineId: 'machine-a3',
      pid: 4242,
      updatedAtMs: Date.now(),
      issues: [],
      e2ee: { workspaces: incompatible }
    }),
    resetDaemonE2eeIdentity: async (msg) => {
      resetCalls.push(msg)
      incompatible = [
        {
          workspaceId: 'ws-incompat-1',
          state: 'unlocked'
        }
      ]
      return { ok: true }
    }
  })

  assert.equal(await runtime.start(), true)
  await runtime.setAgentSubsystemEnabled(true)

  // 1. Output backlog captured from spawned app-server stdout/stderr
  const backlog = runtime.getOutputBacklog()
  assert.equal(
    backlog.some((e) => e.stream === 'stdout' && e.chunk.includes('app-server boot')),
    true
  )
  assert.equal(
    backlog.some((e) => e.stream === 'stderr' && e.chunk.includes('app-server warn')),
    true
  )

  // 2. Incompatible E2EE workspaces surfaced on both getAgentSubsystemCliState() and getIncompatibleE2eeWorkspaces()
  await runtime.refreshAgentSubsystemStatus()
  const cliState = runtime.getAgentSubsystemCliState({
    localAgentEnabled: true,
    preventSleepEnabled: false
  })
  assert.deepEqual(
    extractIncompatibleE2eeWorkspaces(cliState).map((w) => w.workspaceId),
    ['ws-incompat-1']
  )
  assert.deepEqual(
    runtime
      .getIncompatibleE2eeWorkspaces({ localAgentEnabled: true, preventSleepEnabled: false })
      .map((w) => w.workspaceId),
    ['ws-incompat-1']
  )

  // 3. Reset forwards to embedded daemon /e2ee/reset-identity and refreshes state
  const resetResult = await runtime.resetIncompatibleLocalE2ee({
    accountId: 'user-a',
    workspaceId: 'ws-incompat-1',
    resetId: '11111111-1111-4111-8111-111111111111',
    localAgentEnabled: true,
    preventSleepEnabled: false
  })
  assert.deepEqual(JSON.parse(JSON.stringify(resetCalls)), [
    {
      accountId: 'user-a',
      machineId: 'machine-a3',
      workspaceId: 'ws-incompat-1',
      resetId: '11111111-1111-4111-8111-111111111111'
    }
  ])
  assert.deepEqual(resetResult.incompatibleWorkspaces, [])

  await runtime.shutdown()
})

void test('collectDiagnostics queries daemon/debug-snapshot and returns counts-only NativeEngineDiagnosticsSchema payload', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const { NativeEngineDiagnosticsSchema } =
    await import('../../../../../packages/cloud-api/src/native-engine-diagnostics.ts')
  const requests = []
  const runtime = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'setting',
      setting: true,
      settingAvailable: true,
      nextSource: 'setting',
      restartRequired: false
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-diag.sock',
      ipcPath: '/tmp/lody-diag.sock',
      hostSecret: 'sec',
      uiToken: 'tok',
      dataDir: '/tmp/lody-diag',
      metadata: { version: '0.121.0', pid: 4242 }
    }),
    createHostControl: () => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: 'srv-diag',
        connectionEpoch: 1,
        assignedConnectionId: 'c-diag',
        serverVersion: '0.121.0'
      }),
      request: async (method) => {
        requests.push(method)
        return {
          version: '0.121.0',
          pid: 4242,
          data_dir: '/Users/secret-username/private-path',
          active_connections: [{ id: 'c1' }],
          active_agent_turns: 1,
          recent_events: [{ message: 'secret error text' }]
        }
      },
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 1,
          pid: 4242,
          cloudSyncActive: true
        })
      },
      mintUiToken: async () => ({ uiToken: 'tok' }),
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      configure: () => {},
      updateAccessFence: () => {},
      acquireWindowPort: async () => ({}),
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  // Inactive runtime returns null and never queries hostControl.
  assert.equal(typeof runtime.collectDiagnostics, 'function')
  assert.equal(await runtime.collectDiagnostics('ws-e2ee-1'), null)

  assert.equal(await runtime.start(), true)
  const diag = await runtime.collectDiagnostics('ws-e2ee-1')
  assert.deepEqual(requests, ['daemon/debug-snapshot'])
  const parsed = NativeEngineDiagnosticsSchema.safeParse(diag)
  assert.equal(
    parsed.success,
    true,
    `diagnostics must satisfy strict schema: ${JSON.stringify(diag)}`
  )
  assert.equal(parsed.data.workspace.attached, true)
  assert.equal(parsed.data.engine?.version, '0.121.0')
  assert.equal(parsed.data.engine?.build, 'app-server')
  assert.equal(JSON.stringify(parsed.data).includes('secret-username'), false)
  assert.equal(JSON.stringify(parsed.data).includes('secret error text'), false)

  await runtime.shutdown()
})

test('AppServerRuntime tracks recovery state in getStatus, notifies listeners, and clears on retry or shutdown', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  const stateChanges = []
  const legacyEvents = []
  let capturedMgrOptions = null
  let ready = true
  let retryShouldFail = false

  const runtime = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'setting',
      setting: true,
      settingAvailable: true,
      nextSource: 'setting',
      restartRequired: false
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      endpoint: 'unix:///tmp/lody-recovery.sock',
      ipcPath: '/tmp/lody-recovery.sock',
      hostSecret: 'sec',
      uiToken: 'tok',
      dataDir: '/tmp/lody-recovery',
      metadata: { version: '0.121.0', pid: 4343 }
    }),
    createHostControl: () => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: 'srv-rec',
        connectionEpoch: 1,
        assignedConnectionId: 'c-rec',
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 1,
          pid: 4343,
          cloudSyncActive: true
        }),
        setEnabled: async () => ({ running: true })
      },
      mintUiToken: async () => ({ uiToken: 'tok' }),
      close: () => {}
    }),
    createBridgeManager: (opts) => {
      capturedMgrOptions = opts
      return {
        get isReady() {
          return ready
        },
        start: async () => {
          ready = true
          opts.onReady?.({ connectionEpoch: 1, assignedConnectionId: 'c-rec' })
        },
        retryRecovery: async () => {
          if (retryShouldFail) {
            throw new Error('bridge_retry_failed')
          }
          ready = true
          opts.onReady?.({ connectionEpoch: 2, assignedConnectionId: 'c-rec-2' })
          opts.onBridgeRestarted?.()
        },
        updateAccessFence: () => {},
        reissueActiveWindowPorts: async () => 1,
        shutdown: async () => {
          ready = false
        },
        createShutdownResource: () => ({ name: 'app-server-bridge', close: async () => {} })
      }
    },
    registerPortBroker: () => () => {},
    onRecoveryRequired: (ev) => legacyEvents.push(ev),
    onRecoveryStateChanged: (ev) => stateChanges.push(ev)
  })

  assert.equal(runtime.getStatus().recovery, null)
  assert.equal(await runtime.start(), true)
  assert.equal(runtime.getStatus().recovery, null)
  assert.deepEqual(stateChanges, [])

  const recoveryEvent = {
    reason: 'abnormal-exit',
    fatal: false,
    crashCount: 3,
    detail: 'exitCode=1'
  }
  ready = false
  capturedMgrOptions.onRecoveryRequired(recoveryEvent)

  assert.deepEqual(runtime.getStatus().recovery, recoveryEvent)
  assert.deepEqual(legacyEvents, [recoveryEvent])
  assert.deepEqual(stateChanges, [recoveryEvent])

  retryShouldFail = true
  const failedRetry = await runtime.retryBridgeRecovery()
  assert.equal(failedRetry.ok, false)
  assert.match(failedRetry.error ?? '', /bridge_retry_failed/)
  assert.deepEqual(runtime.getStatus().recovery, recoveryEvent)

  retryShouldFail = false
  const okRetry = await runtime.retryBridgeRecovery()
  assert.equal(okRetry.ok, true)
  assert.equal(runtime.getStatus().recovery, null)
  assert.deepEqual(stateChanges, [recoveryEvent, null])

  const fatalEvent = {
    reason: 'launch-failed',
    fatal: true,
    crashCount: 1,
    detail: 'exitCode=127'
  }
  capturedMgrOptions.onRecoveryRequired(fatalEvent)
  assert.deepEqual(runtime.getStatus().recovery, fatalEvent)

  await runtime.shutdown()
  assert.equal(runtime.getStatus().recovery, null)
  assert.deepEqual(stateChanges, [recoveryEvent, null, fatalEvent, null])
})

async function createListeningUnixServer(sockPath, t) {
  const net = await import('node:net')
  const sockets = new Set()
  const server = net.createServer((sock) => {
    sockets.add(sock)
    sock.on('error', () => {})
    sock.on('close', () => sockets.delete(sock))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(sockPath, () => {
      server.off('error', reject)
      resolve()
    })
  })
  t.after(async () => {
    for (const sock of sockets) sock.destroy()
    await new Promise((resolve) => server.close(() => resolve()))
  })
  return server
}

function makeReadyMetadata(pid, endpoint, version = '0.121.0') {
  return {
    pid,
    endpoint,
    protocolVersion: 1,
    version,
    transport: 'raw-pipe-v1'
  }
}

void test('BUG-036: dead-PID stale app-server.json without hostSecret spawns fresh server without unlinking metadata or lockfiles', async (t) => {
  const { discovery, runtime } = await loadRuntimeModules()
  const dir = await mkdtemp(join(tmpdir(), 'lody-bug036-dead-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runDir = join(dir, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(dir, 0o700)
  const metaPath = join(runDir, 'app-server.json')
  const sockPath = join(runDir, 'app-server.sock')
  const dataDirLock = join(dir, 'app-server.lock')
  const sockLock = join(runDir, 'app-server.sock.lock')
  const deadPid = 999_999_999
  const spawnedPid = 424242

  writeFileSync(metaPath, JSON.stringify(makeReadyMetadata(deadPid, `unix://${sockPath}`)), {
    mode: 0o600
  })
  writeFileSync(dataDirLock, '', { mode: 0o600 })
  writeFileSync(sockLock, '', { mode: 0o600 })

  let spawnCount = 0
  let seenHostSecret = null
  let metadataExistedBeforeSpawn = null
  let locksExistedBeforeSpawn = null

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    discoverEndpoint: () => discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    isPidAlive: (pid) => pid !== deadPid,
    spawnAppServer: async () => {
      spawnCount += 1
      const { existsSync } = await import('node:fs')
      metadataExistedBeforeSpawn = existsSync(metaPath)
      locksExistedBeforeSpawn = existsSync(dataDirLock) && existsSync(sockLock)
      writeFileSync(metaPath, JSON.stringify(makeReadyMetadata(spawnedPid, `unix://${sockPath}`)), {
        mode: 0o600
      })
      return { pid: spawnedPid, hostSecret: 'fresh-spawn-secret', stop: async () => {} }
    },
    createHostControl: (opts) => {
      seenHostSecret = opts.hostSecret
      return {
        isConnected: true,
        connect: async () => ({
          serverInstanceId: 'srv-fresh',
          connectionEpoch: 1,
          assignedConnectionId: 'c-fresh',
          serverVersion: '0.121.0'
        }),
        agentSubsystem: {
          status: async () => ({ running: false, state: 'stopped', connectionEpoch: 1 }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        mintUiToken: async () => ({ uiToken: 'ui-fresh' }),
        close: () => {}
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    assert.equal(spawnCount, 1)
    assert.equal(metadataExistedBeforeSpawn, true)
    assert.equal(locksExistedBeforeSpawn, true)
    assert.equal(seenHostSecret, 'fresh-spawn-secret')
    assert.equal(rt.getStatus().ownership, 'spawned')
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('BUG-036: live/reused PID with missing or refused socket spawns without unlinking metadata and waits for spawned PID', async (t) => {
  const { discovery, runtime, sharedPipe } = await loadRuntimeModules()
  const { existsSync, linkSync, renameSync } = await import('node:fs')
  const dir = await mkdtemp(join(tmpdir(), 'lody-bug036-reused-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runDir = join(dir, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(dir, 0o700)
  const metaPath = join(runDir, 'app-server.json')
  const missingSockPath = join(runDir, 'missing.sock')
  const staleSockPath = join(runDir, 'stale.sock')

  let linkedStaleSocket = false
  if (process.platform !== 'win32') {
    const tmpSockPath = join(runDir, 'listener.sock')
    const server = await createListeningUnixServer(tmpSockPath, t)
    try {
      linkSync(tmpSockPath, staleSockPath)
      linkedStaleSocket = true
    } catch {
      linkedStaleSocket = false
    }
    await new Promise((resolve) => server.close(() => resolve()))
  }

  const cases = [
    { name: 'missing', sockPath: missingSockPath, probeEndpoint: undefined },
    {
      name: 'refused',
      sockPath: staleSockPath,
      probeEndpoint: linkedStaleSocket
        ? undefined
        : (ipcPath) =>
            sharedPipe.probeAppServerEndpoint(ipcPath, {
              timeoutMs: 250,
              createSocket: () => {
                const sock = new EventEmitter()
                sock.destroy = () => {}
                queueMicrotask(() =>
                  sock.emit(
                    'error',
                    Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
                  )
                )
                return sock
              }
            })
    }
  ]

  for (const [index, entry] of cases.entries()) {
    const spawnedPid = 434343 + index
    writeFileSync(
      metaPath,
      JSON.stringify(makeReadyMetadata(process.pid, `unix://${entry.sockPath}`)),
      { mode: 0o600 }
    )

    let spawnCount = 0
    let spawned = false
    let pollsAfterSpawn = 0
    let seenHostSecret = null
    let metadataExistedBeforeSpawn = null

    const rt = new runtime.AppServerRuntime({
      getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
      discoverEndpoint: () => {
        if (spawned) {
          pollsAfterSpawn += 1
          // Atomically replace on the 2nd poll after spawn so waitForSpawnedServerReady
          // deterministically observes and ignores the pre-existing process.pid metadata first.
          if (pollsAfterSpawn === 2) {
            const tmpPath = join(runDir, `.tmp-app-server-${spawnedPid}.json`)
            writeFileSync(
              tmpPath,
              JSON.stringify(makeReadyMetadata(spawnedPid, `unix://${entry.sockPath}`)),
              { mode: 0o600 }
            )
            renameSync(tmpPath, metaPath)
          }
        }
        return discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} })
      },
      resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
      queryBinaryVersion: async () => '0.121.0',
      ...(entry.probeEndpoint ? { probeEndpoint: entry.probeEndpoint } : {}),
      spawnAppServer: async () => {
        spawnCount += 1
        metadataExistedBeforeSpawn = existsSync(metaPath)
        spawned = true
        return { pid: spawnedPid, hostSecret: 'reused-pid-fresh-secret', stop: async () => {} }
      },
      spawnReadyTimeoutMs: 1_000,
      createHostControl: (opts) => {
        seenHostSecret = opts.hostSecret
        return {
          isConnected: true,
          connect: async () => ({
            serverInstanceId: `srv-reused-${entry.name}`,
            connectionEpoch: 1,
            assignedConnectionId: `c-reused-${entry.name}`,
            serverVersion: '0.121.0'
          }),
          agentSubsystem: {
            status: async () => ({ running: false, state: 'stopped', connectionEpoch: 1 }),
            setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
          },
          mintUiToken: async () => ({ uiToken: 'ui-reused' }),
          close: () => {}
        }
      },
      createBridgeManager: () => ({
        isReady: true,
        start: async () => {},
        updateAccessFence: () => {},
        shutdown: async () => {}
      }),
      registerPortBroker: () => () => {}
    })

    try {
      assert.equal(await rt.start(), true, entry.name)
      assert.equal(spawnCount, 1, entry.name)
      assert.ok(pollsAfterSpawn >= 2, entry.name)
      assert.equal(metadataExistedBeforeSpawn, true, entry.name)
      assert.equal(seenHostSecret, 'reused-pid-fresh-secret', entry.name)
      assert.equal(rt.getStatus().ownership, 'spawned', entry.name)
    } finally {
      await rt.shutdown('test_done')
    }
  }
})

void test('BUG-036: live PID with inconclusive probe (timeout or pipe busy) attaches with hostSecret without spawning or unlinking metadata', async (t) => {
  const { discovery, runtime, sharedPipe } = await loadRuntimeModules()
  const { existsSync } = await import('node:fs')
  const dir = await mkdtemp(join(tmpdir(), 'lody-bug036-inconclusive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runDir = join(dir, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(dir, 0o700)
  const metaPath = join(runDir, 'app-server.json')
  const secretPath = join(runDir, 'app-server.host-secret')
  const sockPath = join(runDir, 'app-server.sock')

  writeFileSync(metaPath, JSON.stringify(makeReadyMetadata(process.pid, `unix://${sockPath}`)), {
    mode: 0o600
  })
  writeFileSync(secretPath, 'live-inconclusive-secret\n', { mode: 0o600 })

  const probes = [
    {
      name: 'timeout',
      probeEndpoint: (ipcPath) =>
        sharedPipe.probeAppServerEndpoint(ipcPath, {
          timeoutMs: 30,
          createSocket: () => {
            const sock = new EventEmitter()
            sock.destroy = () => {}
            return sock
          }
        })
    },
    {
      name: 'pipe_busy',
      probeEndpoint: (ipcPath) =>
        sharedPipe.probeAppServerEndpoint(ipcPath, {
          kind: 'pipe',
          pipeBusyMaxRetries: 1,
          pipeBusyInitialDelayMs: 1,
          createSocket: () => {
            const sock = new EventEmitter()
            sock.destroy = () => {}
            queueMicrotask(() =>
              sock.emit('error', Object.assign(new Error('ERROR_PIPE_BUSY'), { code: 'EBUSY' }))
            )
            return sock
          }
        })
    }
  ]

  for (const entry of probes) {
    let spawnCount = 0
    let seenHostSecret = null
    const rt = new runtime.AppServerRuntime({
      getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
      discoverEndpoint: () => discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} }),
      resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
      queryBinaryVersion: async () => '0.121.0',
      probeEndpoint: entry.probeEndpoint,
      spawnAppServer: async () => {
        spawnCount += 1
        throw new Error(`must not spawn on inconclusive probe (${entry.name})`)
      },
      createHostControl: (opts) => {
        seenHostSecret = opts.hostSecret
        return {
          isConnected: true,
          connect: async () => ({
            serverInstanceId: `srv-inconclusive-${entry.name}`,
            connectionEpoch: 1,
            assignedConnectionId: `c-inconclusive-${entry.name}`,
            serverVersion: '0.121.0'
          }),
          agentSubsystem: {
            status: async () => ({ running: true, state: 'running', connectionEpoch: 1 }),
            setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
          },
          mintUiToken: async () => ({ uiToken: 'ui-inconclusive' }),
          close: () => {}
        }
      },
      createBridgeManager: () => ({
        isReady: true,
        start: async () => {},
        updateAccessFence: () => {},
        shutdown: async () => {}
      }),
      registerPortBroker: () => () => {}
    })

    try {
      assert.equal(await rt.start(), true, entry.name)
      assert.equal(spawnCount, 0, entry.name)
      assert.equal(existsSync(metaPath), true, entry.name)
      const storedMeta = JSON.parse(await readFile(metaPath, 'utf8'))
      assert.equal(storedMeta.pid, process.pid, entry.name)
      assert.equal(seenHostSecret, 'live-inconclusive-secret', entry.name)
      assert.equal(rt.getStatus().ownership, 'attached', entry.name)
    } finally {
      await rt.shutdown('test_done')
    }
  }
})

void test('BUG-036: waitForSpawnedServerReady ignores stale pre-existing metadata PID until spawned PID writes metadata, and times out cleanly', async () => {
  const { runtime } = await loadRuntimeModules()
  const stalePid = 11111
  const spawnedPid = 22222
  let pollsAfterSpawn = 0
  let spawned = false
  let seenHostSecret = null

  const makeDiscovery = (pid) => ({
    status: 'ready',
    source: 'metadata',
    dataDir: '/tmp/lody-wait-pid',
    endpoint: 'unix:///tmp/lody-wait-pid/run/app-server.sock',
    ipcPath: '/tmp/lody-wait-pid/run/app-server.sock',
    metadata: makeReadyMetadata(pid, 'unix:///tmp/lody-wait-pid/run/app-server.sock')
  })

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    isPidAlive: () => false,
    discoverEndpoint: () => {
      if (!spawned) {
        return makeDiscovery(stalePid)
      }
      pollsAfterSpawn += 1
      return pollsAfterSpawn < 3 ? makeDiscovery(stalePid) : makeDiscovery(spawnedPid)
    },
    spawnAppServer: async () => {
      spawned = true
      return { pid: spawnedPid, hostSecret: 'fresh-secret', stop: async () => {} }
    },
    spawnReadyTimeoutMs: 1_000,
    createHostControl: (opts) => {
      seenHostSecret = opts.hostSecret
      return {
        isConnected: true,
        connect: async () => ({
          serverInstanceId: 'srv-wait',
          connectionEpoch: 1,
          assignedConnectionId: 'c-wait',
          serverVersion: '0.121.0'
        }),
        agentSubsystem: {
          status: async () => ({ running: false, state: 'stopped', connectionEpoch: 1 }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        mintUiToken: async () => ({ uiToken: 'ui-wait' }),
        close: () => {}
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    assert.ok(pollsAfterSpawn >= 3, `expected at least 3 polls after spawn, got ${pollsAfterSpawn}`)
    assert.equal(seenHostSecret, 'fresh-secret')
    assert.equal(rt.getStatus().ownership, 'spawned')
  } finally {
    await rt.shutdown('test_done')
  }

  let timeoutStopped = false
  let hostCreated = false
  const timeoutRt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    isPidAlive: () => false,
    discoverEndpoint: () => makeDiscovery(stalePid),
    spawnAppServer: async () => ({
      pid: spawnedPid,
      hostSecret: 'fresh-secret',
      stop: async () => {
        timeoutStopped = true
      }
    }),
    spawnReadyTimeoutMs: 80,
    createHostControl: () => {
      hostCreated = true
      throw new Error('must not connect on stale-PID timeout')
    },
    createBridgeManager: () => {
      throw new Error('must not create bridge on stale-PID timeout')
    },
    registerPortBroker: () => () => {}
  })

  assert.equal(await timeoutRt.start(), false)
  assert.equal(timeoutStopped, true)
  assert.equal(hostCreated, false)
  assert.equal(timeoutRt.getStatus().ownership, 'none')
})

void test('BUG-036: live reachable server attachment remains unchanged for metadata and env discovery', async (t) => {
  const { discovery, runtime } = await loadRuntimeModules()
  const dir = await mkdtemp(join(tmpdir(), 'lody-bug036-live-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runDir = join(dir, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(dir, 0o700)
  const metaPath = join(runDir, 'app-server.json')
  const secretPath = join(runDir, 'app-server.host-secret')
  const sockPath = join(runDir, 'app-server.sock')

  await createListeningUnixServer(sockPath, t)
  writeFileSync(metaPath, JSON.stringify(makeReadyMetadata(process.pid, `unix://${sockPath}`)), {
    mode: 0o600
  })
  writeFileSync(secretPath, 'live-host-secret\n', { mode: 0o600 })

  let metaSpawns = 0
  let metaSeenSecret = null
  const metaRt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    discoverEndpoint: () => discovery.discoverAppServerForDesktop({ dataDir: dir, env: {} }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    spawnAppServer: async () => {
      metaSpawns += 1
      throw new Error('must not spawn when metadata server is live and reachable')
    },
    createHostControl: (opts) => {
      metaSeenSecret = opts.hostSecret
      return {
        isConnected: true,
        connect: async () => ({
          serverInstanceId: 'srv-live-meta',
          connectionEpoch: 1,
          assignedConnectionId: 'c-live-meta',
          serverVersion: '0.121.0'
        }),
        agentSubsystem: {
          status: async () => ({ running: true, state: 'running', connectionEpoch: 1 }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        mintUiToken: async () => ({ uiToken: 'ui-live-meta' }),
        close: () => {}
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    const { existsSync } = await import('node:fs')
    assert.equal(await metaRt.start(), true)
    assert.equal(metaSpawns, 0)
    assert.equal(existsSync(metaPath), true)
    assert.equal(metaSeenSecret, 'live-host-secret')
    assert.equal(metaRt.getStatus().ownership, 'attached')
  } finally {
    await metaRt.shutdown('test_done')
  }

  let envSpawns = 0
  let envSeenSecret = null
  const envRt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    discoverEndpoint: () =>
      discovery.discoverAppServerForDesktop({
        dataDir: dir,
        env: {
          LODY_APP_SERVER_ENDPOINT: `unix://${sockPath}`,
          LODY_APP_SERVER_HOST_SECRET: 'env-host-secret'
        }
      }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    spawnAppServer: async () => {
      envSpawns += 1
      throw new Error('must not spawn for explicit env endpoint')
    },
    createHostControl: (opts) => {
      envSeenSecret = opts.hostSecret
      return {
        isConnected: true,
        connect: async () => ({
          serverInstanceId: 'srv-live-env',
          connectionEpoch: 1,
          assignedConnectionId: 'c-live-env',
          serverVersion: '0.121.0'
        }),
        agentSubsystem: {
          status: async () => ({ running: true, state: 'running', connectionEpoch: 1 }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        mintUiToken: async () => ({ uiToken: 'ui-live-env' }),
        close: () => {}
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await envRt.start(), true)
    assert.equal(envSpawns, 0)
    assert.equal(envSeenSecret, 'env-host-secret')
    assert.equal(envRt.getStatus().ownership, 'attached')
  } finally {
    await envRt.shutdown('test_done')
  }
})

void test('early spawned child exit stops waitForSpawnedServerReady immediately and leaves clean state', async () => {
  const { runtime } = await loadRuntimeModules()
  let stopCalled = false
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    discoverEndpoint: () => ({
      status: 'absent',
      dataDir: '/tmp/lody-early-exit',
      metadataPath: '/tmp/lody-early-exit/run/app-server.json'
    }),
    spawnAppServer: async () => ({
      pid: 77777,
      hostSecret: 'early-exit-secret',
      exited: Promise.resolve({ code: 1, signal: null }),
      stop: async () => {
        stopCalled = true
      }
    }),
    spawnReadyTimeoutMs: 60_000,
    createHostControl: () => {
      throw new Error('must not create hostControl after early exit')
    }
  })

  assert.equal(await rt.start(), false)
  assert.equal(stopCalled, true)
  const status = rt.getStatus()
  assert.equal(status.ownership, 'none')
  assert.equal(status.serverInstanceId, null)
  assert.equal(status.connectionEpoch, null)
  assert.equal(status.runningServerVersion, null)
  assert.equal(status.upgradeState, 'idle')
})

void test('waitForOldServerExit returns once known PID dies even if stale metadata remains, and cancels on shutdown', async () => {
  const { runtime } = await loadRuntimeModules()
  let oldAlive = true
  let newAlive = true
  let spawned = false
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.2.0',
    isPidAlive: (pid) => (pid === 4444 ? oldAlive : newAlive),
    probeEndpoint: async () => ({ status: 'reachable' }),
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'metadata',
      dataDir: '/tmp/lody-handoff-exit',
      endpoint: 'unix:///tmp/lody-handoff-exit/run/app-server.sock',
      ipcPath: '/tmp/lody-handoff-exit/run/app-server.sock',
      hostSecret: spawned ? 'new-secret' : 'old-secret',
      metadata: makeReadyMetadata(
        spawned ? 5555 : 4444,
        'unix:///tmp/lody-handoff-exit/run/app-server.sock',
        spawned ? '0.2.0' : '0.1.0'
      )
    }),
    shutdownHandoffTimeoutMs: 5_000,
    spawnAppServer: async () => {
      spawned = true
      return { pid: 5555, hostSecret: 'new-secret', stop: async () => {} }
    },
    createHostControl: (opts) => ({
      connect: async () => ({
        serverInstanceId: opts.hostSecret === 'old-secret' ? 'srv-old' : 'srv-new',
        connectionEpoch: opts.hostSecret === 'old-secret' ? 1 : 2,
        assignedConnectionId: 'c1',
        serverVersion: opts.hostSecret === 'old-secret' ? '0.1.0' : '0.2.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 1,
          version: '0.1.0',
          serverInstanceId: 'srv-old',
          activeAgentTurns: 0,
          pid: 4444
        }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 2 })
      },
      shutdownServer: async () => {
        // Old PID dies, but stale metadata still reports status: 'ready' until new server replaces it.
        if (opts.hostSecret === 'old-secret') oldAlive = false
        else newAlive = false
        return { accepted: true, shuttingDown: true }
      },
      mintUiToken: async () => ({ uiToken: 'ui-new' }),
      close: () => {}
    }),
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    assert.equal(spawned, true)
    assert.equal(rt.getStatus().ownership, 'spawned')
    assert.equal(rt.getStatus().serverInstanceId, 'srv-new')
  } finally {
    await rt.shutdown('test_done')
  }

  let notifyWaiting
  const waitingStarted = new Promise((resolve) => {
    notifyWaiting = resolve
  })
  const cancelRt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.2.0',
    isPidAlive: () => true,
    probeEndpoint: async () => ({ status: 'reachable' }),
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'metadata',
      dataDir: '/tmp/lody-handoff-cancel',
      endpoint: 'unix:///tmp/lody-handoff-cancel/run/app-server.sock',
      ipcPath: '/tmp/lody-handoff-cancel/run/app-server.sock',
      hostSecret: 'old-secret',
      metadata: makeReadyMetadata(
        4444,
        'unix:///tmp/lody-handoff-cancel/run/app-server.sock',
        '0.1.0'
      )
    }),
    shutdownHandoffTimeoutMs: 60_000,
    createHostControl: () => ({
      connect: async () => ({
        serverInstanceId: 'srv-old',
        connectionEpoch: 7,
        assignedConnectionId: 'c1',
        serverVersion: '0.1.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 7,
          version: '0.1.0',
          serverInstanceId: 'srv-old',
          activeAgentTurns: 0,
          pid: 4444
        }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 7 })
      },
      shutdownServer: async () => {
        queueMicrotask(notifyWaiting)
        return { accepted: true, shuttingDown: true }
      },
      mintUiToken: async () => ({ uiToken: 'ui-old' }),
      close: () => {}
    })
  })

  const startPromise = cancelRt.start()
  await waitingStarted
  await cancelRt.shutdown('cancelled')
  assert.equal(await startPromise, false)
  const cancelStatus = cancelRt.getStatus()
  assert.equal(cancelStatus.ownership, 'none')
  assert.equal(cancelStatus.serverInstanceId, null)
  assert.equal(cancelStatus.connectionEpoch, null)
  assert.equal(cancelStatus.runningServerVersion, null)
  assert.equal(cancelStatus.activeAgentTurns, null)
})

void test('startInternal leaves no dirty ownership or epoch fields when 2A handoff fails', async () => {
  const { runtime } = await loadRuntimeModules()
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => '/usr/bin/fake-lody-app-server',
    queryBinaryVersion: async () => '0.2.0',
    probeEndpoint: async () => ({ status: 'reachable' }),
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'metadata',
      dataDir: '/tmp/lody-dirty-state',
      endpoint: 'unix:///tmp/lody-dirty-state/run/app-server.sock',
      ipcPath: '/tmp/lody-dirty-state/run/app-server.sock',
      hostSecret: 'old-secret',
      metadata: makeReadyMetadata(8888, 'unix:///tmp/lody-dirty-state/run/app-server.sock', '0.1.0')
    }),
    waitForServerExit: async () => false,
    createHostControl: () => ({
      connect: async () => ({
        serverInstanceId: 'srv-old',
        connectionEpoch: 9,
        assignedConnectionId: 'c-old',
        serverVersion: '0.1.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: 9,
          version: '0.1.0',
          serverInstanceId: 'srv-old',
          activeAgentTurns: 0,
          pid: 8888
        }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 9 })
      },
      shutdownServer: async () => ({ accepted: true, shuttingDown: true }),
      mintUiToken: async () => ({ uiToken: 'ui-old' }),
      close: () => {}
    })
  })

  assert.equal(await rt.start(), false)
  const status = rt.getStatus()
  assert.equal(status.active, false)
  assert.equal(status.ownership, 'none')
  assert.equal(status.serverInstanceId, null)
  assert.equal(status.connectionEpoch, null)
  assert.equal(status.runningServerVersion, null)
  assert.equal(status.activeAgentTurns, null)
  assert.equal(status.upgradeState, 'idle')
})

void test('PR1: DesktopHost disconnect reconnects live server, restores agent, and preserves E2EE cutover fence', async (t) => {
  let hostDisconnected = null
  let hostConnected = true
  let connectCalls = 0
  let setEnabledCalls = 0
  let spawnCalls = 0

  const { rt } = await createRuntimeHarness(t, {
    fakeTimers: true,
    runtimeOptions: {
      recoveryBackoffMs: [5, 5, 5],
      isPidAlive: () => true,
      probeEndpoint: async () => ({ status: 'listening' }),
      spawnAppServer: async () => {
        spawnCalls += 1
        throw new Error('must not respawn when server is still reachable')
      },
      discoverEndpoint: () => ({
        status: 'ready',
        source: 'metadata',
        endpoint: 'unix:///tmp/lody-reconnect.sock',
        ipcPath: '/tmp/lody-reconnect.sock',
        hostSecret: 'secret-1',
        uiToken: 'ui-1',
        dataDir: '/tmp/lody-reconnect',
        metadata: { version: '0.121.0', pid: 4444 }
      })
    },
    createHostControl: (opts) => {
      hostDisconnected = opts.onDisconnected
      return {
        get isConnected() {
          return hostConnected
        },
        connect: async () => {
          connectCalls += 1
          hostConnected = true
          return {
            serverInstanceId: `srv-${connectCalls}`,
            connectionEpoch: connectCalls,
            assignedConnectionId: `c-${connectCalls}`,
            serverVersion: '0.121.0'
          }
        },
        agentSubsystem: {
          status: async () => ({ running: true, state: 'running', connectionEpoch: connectCalls }),
          setEnabled: async () => {
            setEnabledCalls += 1
            return {
              running: true,
              state: 'running',
              connectionEpoch: connectCalls,
              cloudSyncActive: true
            }
          }
        },
        mintUiToken: async () => ({ uiToken: `mint-${connectCalls}` }),
        close: () => {
          hostConnected = false
        }
      }
    }
  })

  assert.equal(rt.isE2eeCutoverActive(), false)
  assert.equal(await rt.start(), true)
  await rt.initializeWorkspaceAndAgent(() => true)
  assert.equal(rt.isE2eeCutoverActive(), true)
  assert.equal(connectCalls, 1)
  assert.equal(setEnabledCalls, 1)

  // Simulate transient DesktopHost disconnect while server stays alive.
  hostConnected = false
  hostDisconnected('host_control_disconnected')
  assert.equal(rt.isE2eeCutoverActive(), true, 'E2EE fence must stay active during disconnect')

  await advanceFakeTimers(t, 10)
  assert.equal(spawnCalls, 0)
  assert.equal(connectCalls, 2)
  assert.equal(setEnabledCalls, 2)
  assert.equal(rt.isE2eeCutoverActive(), true)
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'running'
  )

  await rt.shutdown('test_done')
  assert.equal(rt.isE2eeCutoverActive(), false)
})

void test('PR1: spawned server crash respawns, reconfigures bridge with fresh uiToken, reissues ports, and trips breaker after 3 crashes', async (t) => {
  const mintedTokens = []
  let agentEnableCalls = 0
  let alivePid = 8001

  const makeDiscovery = (pid) => ({
    status: 'ready',
    source: 'metadata',
    endpoint: `unix:///tmp/lody-respawn-${pid}.sock`,
    ipcPath: `/tmp/lody-respawn-${pid}.sock`,
    hostSecret: 'ignored',
    uiToken: `seed-ui-${pid}`,
    dataDir: '/tmp/lody-respawn',
    metadata: { version: '0.121.0', pid }
  })

  const harness = await createRuntimeHarness(t, {
    fakeTimers: true,
    useDefaultSpawn: true,
    spawnedBasePid: 8000,
    runtimeOptions: {
      recoveryBackoffMs: [5, 5, 5],
      isPidAlive: (pid) => pid === alivePid,
      probeEndpoint: async () => ({ status: 'listening' }),
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-respawn' }),
      waitForServerReady: async (_timeout, expectedPid) => {
        alivePid = expectedPid
        return makeDiscovery(expectedPid)
      }
    },
    createHostControl: (_opts, id) => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: `srv-${id}`,
        connectionEpoch: id,
        assignedConnectionId: `c-${id}`,
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: id,
          pid: 8000 + id
        }),
        setEnabled: async () => {
          agentEnableCalls += 1
          return {
            running: true,
            state: 'running',
            connectionEpoch: id,
            pid: 8000 + id,
            cloudSyncActive: true
          }
        }
      },
      mintUiToken: async () => {
        const tok = `fresh-ui-token-${id}`
        mintedTokens.push(tok)
        return { uiToken: tok }
      },
      close: () => {}
    })
  })
  const { rt, bridge, exitHandlers, recoveryEvents, resolvedConfigs } = harness

  assert.equal(await rt.start(), true)
  await rt.initializeWorkspaceAndAgent(() => true)
  assert.equal(harness.getSpawnCount(), 1)
  assert.equal(agentEnableCalls, 1)
  assert.equal(mintedTokens[0], 'fresh-ui-token-1')

  // Crash 1 -> respawn 2, fresh uiToken, bridge reconfigure, port reissue, agent restored.
  alivePid = -1
  exitHandlers[0](137, 'SIGKILL')
  assert.equal(rt.isE2eeCutoverActive(), true)
  await advanceFakeTimers(t, 10)
  assert.equal(harness.getSpawnCount(), 2)
  assert.equal(bridge.reconfigureCalls, 1)
  assert.equal(bridge.reissueCalls, 1)
  assert.equal(agentEnableCalls, 2)
  assert.equal(resolvedConfigs[1].endpoint, '/tmp/lody-respawn-8002.sock')
  assert.equal(resolvedConfigs[1].uiToken, 'fresh-ui-token-2')
  assert.equal(recoveryEvents.length, 0)

  // Crash 2 -> respawn 3.
  alivePid = -1
  exitHandlers[1](137, 'SIGKILL')
  await advanceFakeTimers(t, 10)
  assert.equal(harness.getSpawnCount(), 3)
  assert.equal(recoveryEvents.length, 0)

  // Crash 3 -> circuit breaker enters cooldown (no immediate respawn), emits onRecoveryRequired, keeps E2EE fence.
  alivePid = -1
  exitHandlers[2](137, 'SIGKILL')
  await advanceFakeTimers(t, 10)
  assert.equal(harness.getSpawnCount(), 3)
  assert.equal(recoveryEvents.length, 1)
  assert.equal(recoveryEvents[0].crashCount, 3)
  assert.equal(recoveryEvents[0].fatal, false)
  assert.equal(rt.getStatus().recovery?.crashCount, 3)
  assert.equal(rt.isE2eeCutoverActive(), true)

  // Advancing past the 30s cooldown retries automatically instead of staying permanently stopped.
  await advanceFakeTimers(t, 30_000, 1000)
  assert.equal(harness.getSpawnCount(), 4)
  assert.equal(rt.getStatus().recovery, null)

  // Explicit retryBridgeRecovery resets breaker and performs full respawn/reconnect.
  const retryRes = await rt.retryBridgeRecovery()
  assert.equal(retryRes.ok, true)
  assert.equal(harness.getSpawnCount(), 4)
  assert.equal(bridge.reconfigureCalls, 3)
  assert.equal(bridge.reissueCalls, 3)
  assert.equal(rt.getStatus().recovery, null)
  assert.equal(resolvedConfigs.at(-1).endpoint, '/tmp/lody-respawn-8004.sock')
  assert.equal(resolvedConfigs.at(-1).uiToken, 'fresh-ui-token-4')
})

void test('PR1: preempted DesktopHost never auto-respawns and keeps E2EE fence active until shutdown', async (t) => {
  let hostOnPreempted = null
  let hostOnDisconnected = null
  let spawnCalls = 0
  let hostPreempted = false
  let serverAlive = true

  const { rt } = await createRuntimeHarness(t, {
    fakeTimers: true,
    runtimeOptions: {
      recoveryBackoffMs: [5, 5, 5],
      spawnAppServer: async () => {
        spawnCalls += 1
        throw new Error('must not respawn when preempted')
      },
      discoverEndpoint: () => ({
        status: 'ready',
        source: 'metadata',
        endpoint: 'unix:///tmp/lody-preempt.sock',
        ipcPath: '/tmp/lody-preempt.sock',
        hostSecret: 'secret-p',
        uiToken: 'ui-p',
        dataDir: '/tmp/lody-preempt',
        metadata: { version: '0.121.0', pid: 5555 }
      }),
      isPidAlive: () => serverAlive,
      probeEndpoint: async () =>
        serverAlive ? { status: 'listening' } : { status: 'not_listening', code: 'ECONNREFUSED' }
    },
    createHostControl: (opts) => {
      hostOnPreempted = opts.onPreempted
      hostOnDisconnected = opts.onDisconnected
      return {
        get isPreempted() {
          return hostPreempted
        },
        isConnected: true,
        connect: async () => ({
          serverInstanceId: 'srv-p',
          connectionEpoch: 1,
          assignedConnectionId: 'c-p',
          serverVersion: '0.121.0'
        }),
        agentSubsystem: {
          status: async () => ({ running: true, state: 'running', connectionEpoch: 1 }),
          setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1 })
        },
        mintUiToken: async () => ({ uiToken: 'ui-p' }),
        close: () => {}
      }
    }
  })

  assert.equal(await rt.start(), true)
  hostPreempted = true
  serverAlive = false
  hostOnPreempted({ oldEpoch: 1, newEpoch: 2, reason: 'replaced_by_new_host' })
  hostOnDisconnected('host_control_disconnected')
  await advanceFakeTimers(t, 40)
  assert.equal(spawnCalls, 0)
  assert.equal(rt.isE2eeCutoverActive(), true)
  const retryRes = await rt.retryBridgeRecovery()
  assert.equal(retryRes.ok, false)
  assert.equal(retryRes.error, 'host_preempted')
  assert.equal(spawnCalls, 0)

  await rt.shutdown('test_done')
  assert.equal(rt.isE2eeCutoverActive(), false)
})

void test('PR1 P1-1: crash of respawned server during agent restore triggers follow-up retry and breaker', async (t) => {
  let alivePid = -1
  let crashDuringRestore = true

  const makeDiscovery = (pid) => ({
    status: 'ready',
    source: 'metadata',
    endpoint: `unix:///tmp/lody-p1-1-${pid}.sock`,
    ipcPath: `/tmp/lody-p1-1-${pid}.sock`,
    hostSecret: 'ignored',
    uiToken: `ui-${pid}`,
    dataDir: '/tmp/lody-p1-1',
    metadata: { version: '0.121.0', pid }
  })

  const harness = await createRuntimeHarness(t, {
    fakeTimers: true,
    useDefaultSpawn: true,
    spawnedBasePid: 9000,
    runtimeOptions: {
      recoveryBackoffMs: [5, 5, 5],
      isPidAlive: (pid) => pid === alivePid,
      probeEndpoint: async () => ({ status: 'listening' }),
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-p1-1' }),
      waitForServerReady: async (_timeout, expectedPid) => {
        alivePid = expectedPid
        return makeDiscovery(expectedPid)
      }
    },
    createHostControl: (_opts, id) => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: `srv-${id}`,
        connectionEpoch: id,
        assignedConnectionId: `c-${id}`,
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: id,
          pid: 9000 + id
        }),
        setEnabled: async () => {
          // Fault injection: spawned server #2 dies while agent restore is still awaiting.
          if (id === 2 && crashDuringRestore) {
            crashDuringRestore = false
            alivePid = -1
            harness.exitHandlers[1](137, 'SIGKILL')
            throw new Error('server_died_during_restore')
          }
          return {
            running: true,
            state: 'running',
            connectionEpoch: id,
            pid: 9000 + id,
            cloudSyncActive: true
          }
        }
      },
      mintUiToken: async () => ({ uiToken: `tok-${id}` }),
      close: () => {}
    })
  })
  const { rt, exitHandlers, recoveryEvents } = harness

  assert.equal(await rt.start(), true)
  await rt.initializeWorkspaceAndAgent(() => true)
  assert.equal(harness.getSpawnCount(), 1)

  // Crash #1 spawns #2, which dies mid-restore; P1-1 must schedule crash #2 and respawn #3.
  alivePid = -1
  exitHandlers[0](137, 'SIGKILL')
  await advanceFakeTimers(t, 20)
  assert.equal(harness.getSpawnCount(), 3, 'mid-recovery crash must trigger follow-up respawn #3')
  assert.equal(recoveryEvents.length, 0)
  assert.equal(
    rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
    'running'
  )

  // Crash #3 opens the circuit breaker and surfaces recovery banner.
  alivePid = -1
  exitHandlers[2](137, 'SIGKILL')
  await advanceFakeTimers(t, 10)
  assert.equal(harness.getSpawnCount(), 3)
  assert.equal(recoveryEvents.length, 1)
  assert.equal(recoveryEvents[0].crashCount, 3)
})

void test('PR1 P1-2: failed bridge reconfigure after respawn still completes on next retry even when server is reachable', async (t) => {
  let alivePid = -1
  let failNextMint = true

  const makeDiscovery = (pid) => ({
    status: 'ready',
    source: 'metadata',
    endpoint: `unix:///tmp/lody-p1-2-${pid}.sock`,
    ipcPath: `/tmp/lody-p1-2-${pid}.sock`,
    hostSecret: 'ignored',
    uiToken: `ui-${pid}`,
    dataDir: '/tmp/lody-p1-2',
    metadata: { version: '0.121.0', pid }
  })

  const harness = await createRuntimeHarness(t, {
    fakeTimers: true,
    useDefaultSpawn: true,
    spawnedBasePid: 9500,
    runtimeOptions: {
      recoveryBackoffMs: [10, 10, 10],
      isPidAlive: (pid) => pid === alivePid,
      probeEndpoint: async () =>
        alivePid > 0 ? { status: 'listening' } : { status: 'not_listening', code: 'ECONNREFUSED' },
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-p1-2' }),
      waitForServerReady: async (_timeout, expectedPid) => {
        alivePid = expectedPid
        return makeDiscovery(expectedPid)
      }
    },
    createHostControl: (_opts, id) => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: `srv-${id}`,
        connectionEpoch: id,
        assignedConnectionId: `c-${id}`,
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: id,
          pid: 9500 + id
        }),
        setEnabled: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: id,
          pid: 9500 + id,
          cloudSyncActive: true
        })
      },
      mintUiToken: async () => {
        if (id === 2 && failNextMint) {
          failNextMint = false
          throw new Error('transient_mint_timeout')
        }
        return { uiToken: `fresh-tok-${id}` }
      },
      close: () => {}
    }),
    createBridgeManager: (opts, bridge) => ({
      get isReady() {
        return bridge.isReady
      },
      start: async () => {
        bridge.resolvedConfigs.push(await opts.resolveConfig())
      },
      reconfigure: async () => {
        bridge.reconfigureCalls += 1
        bridge.isReady = false
        const cfg = await opts.resolveConfig()
        bridge.resolvedConfigs.push(cfg)
        bridge.isReady = true
        opts.onBridgeRestarted?.()
      },
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => {
        bridge.reissueCalls += 1
        return 1
      },
      shutdown: async () => {}
    })
  })
  const { rt, bridge, exitHandlers, resolvedConfigs } = harness

  assert.equal(await rt.start(), true)
  await rt.initializeWorkspaceAndAgent(() => true)
  assert.equal(harness.getSpawnCount(), 1)

  // Crash server #1 -> spawns server #2 -> mintUiToken fails on reconfigure attempt #1
  // -> retry #2 probes server #2 as reachable and MUST still complete reconfigure + port reissue.
  alivePid = -1
  exitHandlers[0](137, 'SIGKILL')
  await advanceFakeTimers(t, 30, 10)

  assert.equal(
    harness.getSpawnCount(),
    2,
    'must reuse reachable server #2 instead of respawning again'
  )
  assert.equal(
    bridge.reconfigureCalls,
    2,
    'must retry incomplete reconfigure even on host-ready fast path'
  )
  assert.equal(bridge.reissueCalls, 1)
  assert.equal(bridge.isReady, true)
  assert.equal(resolvedConfigs.at(-1).endpoint, '/tmp/lody-p1-2-9502.sock')
  assert.equal(resolvedConfigs.at(-1).uiToken, 'fresh-tok-2')
})

void test('PR1 round-2 P1-1: transient daemon/start BUSY failure with auto-start off retries until success and gates retryBridgeRecovery', async (t) => {
  let alivePid = -1
  let startDaemonCalls = 0
  let failStartDaemonRemaining = 1

  const makeDiscovery = (pid) => ({
    status: 'ready',
    source: 'metadata',
    endpoint: `unix:///tmp/lody-ws-restore-${pid}.sock`,
    ipcPath: `/tmp/lody-ws-restore-${pid}.sock`,
    hostSecret: 'ignored',
    uiToken: `ui-${pid}`,
    dataDir: '/tmp/lody-ws-restore',
    metadata: { version: '0.121.0', pid }
  })

  const harness = await createRuntimeHarness(t, {
    fakeTimers: true,
    useDefaultSpawn: true,
    spawnedBasePid: 9700,
    runtimeOptions: {
      recoveryBackoffMs: [10, 10, 10],
      getLocalAgentAutoStartEnabled: () => false,
      isPidAlive: (pid) => pid === alivePid,
      probeEndpoint: async () =>
        alivePid > 0 ? { status: 'listening' } : { status: 'not_listening', code: 'ECONNREFUSED' },
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-ws-restore' }),
      waitForServerReady: async (_timeout, expectedPid) => {
        alivePid = expectedPid
        return makeDiscovery(expectedPid)
      }
    },
    createHostControl: (_opts, id) => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: `srv-${id}`,
        connectionEpoch: id,
        assignedConnectionId: `c-${id}`,
        serverVersion: '0.121.0'
      }),
      startDaemon: async () => {
        startDaemonCalls += 1
        if (failStartDaemonRemaining > 0) {
          failStartDaemonRemaining -= 1
          throw new Error('BUSY')
        }
        return { running: true, state: 'idle', connectionEpoch: id }
      },
      agentSubsystem: {
        status: async () => ({ running: false, state: 'stopped', connectionEpoch: id }),
        setEnabled: async () => {
          throw new Error('local agent auto-start is off')
        }
      },
      mintUiToken: async () => ({ uiToken: `tok-${id}` }),
      close: () => {}
    })
  })
  const { rt, exitHandlers, recoveryEvents } = harness

  assert.equal(await rt.start(), true)
  await rt.initializeWorkspaceAndAgent(() => false)
  assert.equal(harness.getSpawnCount(), 1)
  assert.equal(startDaemonCalls, 1)

  // Crash server #1 -> respawn #2 -> first daemon/start returns BUSY -> automatic retry succeeds.
  failStartDaemonRemaining = 1
  alivePid = -1
  exitHandlers[0](137, 'SIGKILL')
  await advanceFakeTimers(t, 30, 10)
  assert.equal(
    harness.getSpawnCount(),
    2,
    'must reuse reachable server #2 when retrying daemon/start'
  )
  assert.equal(startDaemonCalls, 3, 'initial (1) + BUSY retry (2) + succeeded retry (3)')
  assert.equal(recoveryEvents.length, 0)

  // If daemon/start keeps failing, banner surfaces after 3 transient failures (without tripping
  // the process-crash breaker) and retryBridgeRecovery must NOT return { ok: true } prematurely.
  failStartDaemonRemaining = 5
  alivePid = -1
  exitHandlers[1](137, 'SIGKILL')
  await advanceFakeTimers(t, 40, 10)
  assert.ok(recoveryEvents.length >= 1, 'persistent daemon/start failure must surface banner')
  assert.equal(recoveryEvents[0].fatal, false)
  assert.equal((await rt.retryBridgeRecovery()).ok, false)

  failStartDaemonRemaining = 0
  assert.equal((await rt.retryBridgeRecovery()).ok, true)
  assert.equal(rt.getStatus().recovery, null)
})

void test('workspace-scoped native epoch event passes workspaceId without global reissueActiveWindowPorts', async () => {
  const { runtime } = await loadRuntimeModules()
  let emitNativeEpoch = null
  const fenceUpdates = []
  let globalReissues = 0

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    resolveAppServerBinary: () => null,
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'env',
      dataDir: '/tmp/lody-scoped-rt',
      endpoint: 'unix:///tmp/lody-scoped-rt/app-server.sock',
      ipcPath: '/tmp/lody-scoped-rt/app-server.sock',
      uiToken: 'tok-scoped-rt'
    }),
    subscribeNativeEpoch: (listener) => {
      emitNativeEpoch = listener
      return () => {
        emitNativeEpoch = null
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: (accountEpoch, workspaceEpoch, reason, workspaceId) => {
        fenceUpdates.push({ accountEpoch, workspaceEpoch, reason, workspaceId })
      },
      reissueActiveWindowPorts: async () => {
        globalReissues += 1
        return 1
      },
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    assert.ok(emitNativeEpoch)

    emitNativeEpoch({ kind: 'workspace', workspaceId: 'ws-a', reason: 'member_removed' })
    assert.deepEqual(fenceUpdates, [
      { accountEpoch: 1, workspaceEpoch: 2, reason: 'member_removed', workspaceId: 'ws-a' }
    ])
    assert.equal(
      globalReissues,
      0,
      'workspace-scoped fence must rely on targeted bridge reissue, not global reissueActiveWindowPorts'
    )

    emitNativeEpoch({ kind: 'workspace', reason: 'global_workspace_reset' })
    assert.deepEqual(fenceUpdates[1], {
      accountEpoch: 1,
      workspaceEpoch: 3,
      reason: 'global_workspace_reset',
      workspaceId: undefined
    })
    assert.equal(globalReissues, 1, 'unscoped workspace fence must still reissue all windows')
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('preparePortBroker buffers early window port requests until bridge manager activates and drops destroyed/navigated windows', async () => {
  const { runtime } = await loadRuntimeModules()
  let earlyListener = null
  let unsubscribedEarly = false
  const acquired = []

  const makeSender = (id, url) => {
    const listeners = new Map()
    let destroyed = false
    const frame = { url, parent: null }
    const sender = {
      id,
      isDestroyed: () => destroyed,
      on: (event, fn) => {
        const set = listeners.get(event) ?? new Set()
        set.add(fn)
        listeners.set(event, set)
      },
      removeListener: (event, fn) => {
        listeners.get(event)?.delete(fn)
      },
      emit: (event) => {
        for (const fn of [...(listeners.get(event) ?? [])]) {
          fn()
        }
      },
      destroy: () => {
        destroyed = true
        sender.emit('destroyed')
      }
    }
    return { sender, senderFrame: frame }
  }

  let releaseDiscovery
  const discoveryGate = new Promise((resolve) => {
    releaseDiscovery = resolve
  })

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'setting' }),
    resolveAppServerBinary: () => null,
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'env',
      dataDir: '/tmp/lody-early-port',
      endpoint: 'unix:///tmp/lody-early-port/app-server.sock',
      ipcPath: '/tmp/lody-early-port/app-server.sock',
      uiToken: 'tok-early-port'
    }),
    subscribePortAcquire: (listener) => {
      earlyListener = listener
      return () => {
        unsubscribedEarly = true
        earlyListener = null
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {
        await discoveryGate
      },
      acquireWindowPort: async (event, nonce, scope) => {
        acquired.push({ windowId: event.sender.id, nonce, accountEpoch: scope.accountEpoch })
        return { ok: true, windowId: event.sender.id }
      },
      updateAccessFence: () => {},
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    rt.preparePortBroker()
    assert.ok(earlyListener, 'preparePortBroker must arm the early acquire listener')

    const liveWin = makeSender(101, 'file:///app/index.html')
    const destroyedWin = makeSender(102, 'file:///app/index.html')
    const navigatedWin = makeSender(103, 'file:///app/index.html')

    earlyListener({ sender: liveWin.sender, senderFrame: liveWin.senderFrame }, 'nonce-old')
    earlyListener({ sender: liveWin.sender, senderFrame: liveWin.senderFrame }, 'nonce-latest')
    earlyListener(
      { sender: destroyedWin.sender, senderFrame: destroyedWin.senderFrame },
      'nonce-destroyed'
    )
    earlyListener(
      { sender: navigatedWin.sender, senderFrame: navigatedWin.senderFrame },
      'nonce-navigated'
    )

    destroyedWin.sender.destroy()
    navigatedWin.sender.emit('did-navigate')

    const startPromise = rt.start()
    releaseDiscovery()
    assert.equal(await startPromise, true)
    assert.equal(
      unsubscribedEarly,
      true,
      'early listener must disarm before normal broker takes over'
    )

    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(acquired, [{ windowId: 101, nonce: 'nonce-latest', accountEpoch: 1 }])
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('preparePortBroker flush preserves in-app hash navigation while dropping cross-document and cross-origin navigation', async () => {
  const { runtime } = await loadRuntimeModules()
  let earlyListener = null
  const acquired = []

  const makeSender = (id, url) => {
    const listeners = new Map()
    const frame = { url, parent: null }
    const sender = {
      id,
      isDestroyed: () => false,
      on: (event, fn) => {
        const set = listeners.get(event) ?? new Set()
        set.add(fn)
        listeners.set(event, set)
      },
      removeListener: (event, fn) => {
        listeners.get(event)?.delete(fn)
      }
    }
    return { sender, senderFrame: frame }
  }

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'setting' }),
    resolveAppServerBinary: () => null,
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'env',
      dataDir: '/tmp/lody-early-hash',
      endpoint: 'unix:///tmp/lody-early-hash/app-server.sock',
      ipcPath: '/tmp/lody-early-hash/app-server.sock',
      uiToken: 'tok-early-hash'
    }),
    subscribePortAcquire: (listener) => {
      earlyListener = listener
      return () => {
        earlyListener = null
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      acquireWindowPort: async (event, nonce) => {
        acquired.push({ windowId: event.sender.id, nonce, url: event.senderFrame?.url })
        return { ok: true, windowId: event.sender.id }
      },
      updateAccessFence: () => {},
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
    rt.preparePortBroker()
    assert.ok(earlyListener)

    const hashWin = makeSender(301, 'file:///app/out/renderer/index.html#/')
    const pathWin = makeSender(302, 'file:///app/out/renderer/index.html#/')
    const crossOriginWin = makeSender(303, 'http://127.0.0.1:5173/#/')

    earlyListener({ sender: hashWin.sender, senderFrame: hashWin.senderFrame }, 'nonce-hash-early')
    earlyListener({ sender: pathWin.sender, senderFrame: pathWin.senderFrame }, 'nonce-path-early')
    earlyListener(
      { sender: crossOriginWin.sender, senderFrame: crossOriginWin.senderFrame },
      'nonce-cross-early'
    )

    // In-app HashRouter redirect vs full document / cross-origin change before runtime activates.
    hashWin.senderFrame.url = 'file:///app/out/renderer/index.html#/local-selfhost/chat'
    pathWin.senderFrame.url = 'file:///app/out/renderer/other.html#/'
    crossOriginWin.senderFrame.url = 'https://evil.example/#/'

    assert.equal(await rt.start(), true)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(acquired, [
      {
        windowId: 301,
        nonce: 'nonce-hash-early',
        url: 'file:///app/out/renderer/index.html#/local-selfhost/chat'
      }
    ])
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('preparePortBroker is a no-op when Rust engine cutover is disabled', async () => {
  const { runtime } = await loadRuntimeModules()
  let subscribed = false
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: false, source: 'default' }),
    subscribePortAcquire: () => {
      subscribed = true
      return () => {}
    }
  })
  rt.preparePortBroker()
  assert.equal(subscribed, false)
})

function createLifecycleTestTimers() {
  let nextId = 1
  const pending = new Map()
  return {
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++
        pending.set(id, { fn, ms })
        return { id }
      },
      clearTimeout(handle) {
        pending.delete(handle.id)
      }
    },
    flushAll() {
      const items = [...pending.values()]
      pending.clear()
      for (const item of items) item.fn()
    },
    get pendingCount() {
      return pending.size
    }
  }
}

void test('non-Next build never binds power lifecycle or sends runtime/* requests', async (t) => {
  const requests = []
  let powerSubscribed = false
  const h = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: false },
    runtimeOptions: {
      discoverEndpoint: () => ({
        status: 'absent',
        dataDir: '/tmp/lody-non-next-lc',
        metadataPath: '/tmp/lody-non-next-lc/app-server.json'
      }),
      spawnAppServer: async () => ({
        hostSecret: 'sec-non-next',
        pid: 9101,
        stop: async () => {}
      }),
      waitForServerReady: async () => ({
        status: 'ready',
        source: 'metadata',
        dataDir: '/tmp/lody-non-next-lc',
        endpoint: 'unix:///tmp/lody-non-next-lc/app-server.sock',
        ipcPath: '/tmp/lody-non-next-lc/app-server.sock',
        metadata: { pid: 9101, version: '0.121.0' }
      }),
      subscribePowerLifecycle: () => {
        powerSubscribed = true
        return () => {}
      }
    },
    createHostControl: () => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: 'srv-non-next',
        connectionEpoch: 1,
        assignedConnectionId: 'c-1',
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({ running: true, state: 'running', connectionEpoch: 1, pid: 9101 }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 1, pid: 9101 })
      },
      mintUiToken: async () => ({ uiToken: 'tok-non-next' }),
      request: async (method, params) => {
        requests.push({ method, params })
        return {}
      },
      close: () => {}
    })
  })

  assert.equal(await h.rt.start(), true)
  assert.equal(powerSubscribed, false)
  assert.equal(h.electronMock.app.listenerCount('browser-window-focus'), 0)
  assert.equal(h.electronMock.app.listenerCount('child-process-gone'), 0)
  assert.equal(h.rt.getNextRuntimeLifecycleState(), null)
  assert.equal(await h.rt.notifyNetworkChanged(false), null)
  assert.equal(await h.rt.trimMemory({ targetBytes: 1024 }), null)
  assert.deepEqual(requests, [])
})

void test('Next cannot take over or upgrade an older desktop discovered in the same profile', async (t) => {
  const dataDir = '/tmp/lody-attached-next'
  for (const uiToken of [undefined, 'synthetic-ui-token']) {
    const h = await createRuntimeHarness(t, {
      loaderOptions: { nextBuild: true },
      runtimeOptions: {
        discoverEndpoint: () => ({
          status: 'ready',
          source: 'metadata',
          dataDir,
          endpoint: 'unix:///tmp/lody-attached-next/app-server.sock',
          ipcPath: '/tmp/lody-attached-next/app-server.sock',
          hostSecret: 'not-our-child',
          uiToken,
          metadata: { pid: 8010, version: '0.110.0' }
        }),
        isPidAlive: () => true,
        probeEndpoint: async () => ({ status: 'listening' }),
        spawnAppServer: () => assert.fail('must leave the live profile alone')
      }
    })
    assert.equal(await h.rt.start(), Boolean(uiToken))
    assert.equal(h.rt.isHostControlActive, false)
    assert.equal(h.rt.getNextRuntimeLifecycleState(), null)
    assert.equal(await h.rt.setAgentSubsystemEnabled(false), null)
    assert.equal(await h.rt.notifyNetworkChanged(false), null)
    assert.equal(await h.rt.trimMemory({ maxRooms: 2 }), null)
    if (uiToken) assert.equal(h.resolvedConfigs[0].uiToken, uiToken)
    await h.rt.shutdown()
    assert.equal(h.hosts.length, 0, 'authenticating would revoke the other desktop host')
  }
})

void test('managed Next host wires power/network/trimMemory with active-turn guard and failure isolation', async (t) => {
  const clock = createLifecycleTestTimers()
  const requests = []
  let agentRunning = true
  let activeTurns = 0
  let cloudSyncActive = false
  let sorbetMirrorActive = false
  let e2eeGatewayActive = false
  let suspendBusyOnce = true
  let wasRunning = true
  let closeCalls = 0
  let rejectNextTrim = false
  let emitPower = null
  let unsubscribed = false
  const window = {}

  const h = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true, productWindows: new Set([window]) },
    runtimeOptions: {
      discoverEndpoint: () => ({
        status: 'absent',
        dataDir: '/tmp/lody-managed-next',
        metadataPath: '/tmp/lody-managed-next/app-server.json'
      }),
      spawnAppServer: async () => ({
        hostSecret: 'sec-managed',
        pid: 9201,
        stop: async () => {}
      }),
      waitForServerReady: async () => ({
        status: 'ready',
        source: 'metadata',
        dataDir: '/tmp/lody-managed-next',
        endpoint: 'unix:///tmp/lody-managed-next/app-server.sock',
        ipcPath: '/tmp/lody-managed-next/app-server.sock',
        metadata: { pid: 9201, version: '0.121.0' }
      }),
      subscribePowerLifecycle: (listener) => {
        emitPower = listener
        return () => {
          unsubscribed = true
          emitPower = null
        }
      },
      lifecycleTimers: clock.timers,
      lifecycleNetworkDebounceMs: 100,
      lifecycleSuspendBudgetMs: 2500
    },
    createHostControl: () => ({
      isConnected: true,
      isNextHostNegotiated: true,
      serverInstanceId: 'srv-next-1',
      connectionEpoch: 7,
      connect: async () => ({
        serverInstanceId: 'srv-next-1',
        connectionEpoch: 7,
        assignedConnectionId: 'c-7',
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: agentRunning,
          state: agentRunning ? 'running' : 'stopped',
          connectionEpoch: 7,
          activeAgentTurns: activeTurns,
          cloudSyncActive,
          sorbetMirrorActive,
          e2eeGatewayActive,
          connectedWorkspaces: [],
          pid: 9201
        }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: 7, pid: 9201 })
      },
      mintUiToken: async () => ({ uiToken: 'tok-next-1' }),
      request: async (method, params) => {
        requests.push({ method, params })
        if (method === 'runtime/networkChanged') {
          return {
            instanceId: params.instanceId,
            connectionEpoch: params.connectionEpoch,
            version: params.version,
            accepted: true
          }
        }
        if (method === 'runtime/suspend') {
          if (suspendBusyOnce) {
            suspendBusyOnce = false
            throw Object.assign(new Error('busy'), { code: -32004 })
          }
          return {
            instanceId: params.instanceId,
            connectionEpoch: params.connectionEpoch,
            seq: params.seq,
            suspended: true,
            documentLockReleased: true,
            encryptedLockReleased: true
          }
        }
        if (method === 'runtime/resume') {
          if (wasRunning) {
            wasRunning = false
            return { ...params, alreadyRunning: true }
          }
          return {
            instanceId: params.instanceId,
            connectionEpoch: params.connectionEpoch,
            seq: params.seq,
            resumed: true,
            identityVerified: true,
            permissionsVerified: true,
            observationsVerified: true
          }
        }
        if (method === 'runtime/trimMemory') {
          if (rejectNextTrim) throw new Error('boom')
          return {
            instanceId: params.instanceId,
            connectionEpoch: params.connectionEpoch,
            seq: params.seq,
            trimmedRooms: 3,
            trimmedBytes: 4096,
            pendingWritesPreserved: true
          }
        }
        throw new Error(`unexpected ${method}`)
      },
      close: () => {
        closeCalls += 1
      }
    })
  })

  const { app, net } = h.electronMock
  net.online = false
  assert.equal(await h.rt.start(), true)
  assert.deepEqual(structuredClone(h.rt.getNextRuntimeLifecycleState()), {
    instanceId: 'srv-next-1',
    epoch: 7,
    phase: 'running'
  })

  const flushHints = async () => {
    clock.flushAll()
    await flushMicrotasks(20)
  }
  await flushHints()
  assert.deepEqual(structuredClone(requests), [
    {
      method: 'runtime/networkChanged',
      params: { instanceId: 'srv-next-1', connectionEpoch: 7, version: 1, online: false }
    }
  ])
  net.online = true
  app.emit('browser-window-focus', {}, {})
  await flushHints()
  assert.equal(requests.length, 1)
  app.emit('browser-window-focus', {}, window)
  await flushHints()
  assert.equal(requests.at(-1).params.version, 2)
  assert.equal(requests.at(-1).params.online, true)
  requests.length = 0

  // lock-screen / unlock-screen must never pause the shared managed host.
  emitPower({ kind: 'sleep', at: 10, raw: 'lock-screen' })
  emitPower({ kind: 'wake', at: 20, sleptAt: 10, raw: 'unlock-screen' })
  await flushMicrotasks()
  assert.deepEqual(requests, [])

  // Enabled Agent blocks suspend even with 0 turns.
  emitPower({ kind: 'sleep', at: 25, raw: 'suspend' })
  await flushMicrotasks()
  assert.deepEqual(requests, [])

  // Active turns, cloud sync, sorbet mirror, or e2ee gateway all block suspend.
  agentRunning = false
  activeTurns = 1
  emitPower({ kind: 'sleep', at: 30, raw: 'suspend' })
  await flushMicrotasks()
  assert.deepEqual(requests, [])

  activeTurns = 0
  sorbetMirrorActive = true
  emitPower({ kind: 'sleep', at: 32, raw: 'suspend' })
  await flushMicrotasks()
  assert.deepEqual(requests, [])

  sorbetMirrorActive = false
  e2eeGatewayActive = true
  emitPower({ kind: 'sleep', at: 34, raw: 'suspend' })
  await flushMicrotasks()
  assert.deepEqual(requests, [])

  // Busy (-32004) must never claim suspended or disconnect other connections.
  e2eeGatewayActive = false
  cloudSyncActive = false
  emitPower({ kind: 'sleep', at: 36, raw: 'suspend' })
  await flushMicrotasks()
  assert.equal(requests.at(-1)?.method, 'runtime/suspend')
  assert.equal(h.rt.getNextRuntimeLifecycleState()?.phase, 'unknown')
  assert.equal(closeCalls, 0)

  net.online = false
  emitPower({ kind: 'wake', at: 37, raw: 'resume' })
  await flushMicrotasks(20)
  assert.equal(h.rt.getNextRuntimeLifecycleState()?.phase, 'running')
  await flushHints()
  assert.equal(requests.at(-1).params.version, 3)
  assert.equal(requests.at(-1).params.online, false)

  // With all shared resources idle, suspend confirms and wake resumes once.
  emitPower({ kind: 'sleep', at: 40, raw: 'suspend' })
  await flushMicrotasks()
  assert.equal(requests.at(-1)?.method, 'runtime/suspend')
  assert.equal(requests.at(-1)?.params.instanceId, 'srv-next-1')
  assert.equal(requests.at(-1)?.params.connectionEpoch, 7)
  assert.equal(requests.at(-1)?.params.budgetMs, 2500)
  assert.equal(h.rt.getNextRuntimeLifecycleState()?.phase, 'suspended')

  app.emit('child-process-gone', {}, { reason: 'oom' })
  await flushMicrotasks()
  assert.equal(requests.at(-1).method, 'runtime/suspend')

  // If unlock-screen arrives while suspended (e.g. OS fired unlock before coalesced resume), resume runs.
  emitPower({ kind: 'wake', at: 50, sleptAt: 40, raw: 'unlock-screen' })
  await flushMicrotasks()
  assert.equal(requests.at(-1)?.method, 'runtime/resume')
  assert.equal(requests.at(-1)?.params.connectionEpoch, 7)
  assert.equal(h.rt.getNextRuntimeLifecycleState()?.phase, 'running')

  // Subsequent resume while already running sends no duplicate RPC.
  const countBeforeDupResume = requests.length
  emitPower({ kind: 'wake', at: 60, sleptAt: 40, raw: 'resume' })
  await flushMicrotasks()
  assert.equal(requests.length, countBeforeDupResume)

  // Coalesced network hint sends strictly once with the latest value.
  const net1 = h.rt.notifyNetworkChanged(false)
  const net2 = h.rt.notifyNetworkChanged(true)
  clock.flushAll()
  const [res1, res2] = await Promise.all([net1, net2])
  assert.equal(res1?.ok, true)
  assert.equal(res2?.ok, true)
  assert.equal(requests.at(-1)?.method, 'runtime/networkChanged')
  assert.equal(requests.at(-1)?.params.connectionEpoch, 7)
  assert.equal(requests.at(-1)?.params.online, true)
  assert.equal(requests.at(-1)?.params.version, 4)

  // Other crashes and ordinary process exits must not trigger cache eviction.
  app.emit('render-process-gone', {}, {}, { reason: 'crashed' })
  app.emit('child-process-gone', {}, { reason: 'clean-exit' })
  await flushMicrotasks()
  assert.equal(requests.at(-1).method, 'runtime/networkChanged')
  for (const emit of [
    () => app.emit('render-process-gone', {}, {}, { reason: 'oom' }),
    () => app.emit('child-process-gone', {}, { reason: 'memory-eviction' })
  ]) {
    const before = requests.length
    emit()
    await flushMicrotasks()
    assert.equal(requests.length, before + 1)
    assert.equal(requests.at(-1).method, 'runtime/trimMemory')
    assert.equal(requests.at(-1).params.connectionEpoch, 7)
    assert.equal(h.rt.getNextRuntimeLifecycleState().phase, 'running')
  }

  // trimMemory succeeds, and transport failure is isolated without breaking runtime.
  const trimOk = await h.rt.trimMemory({ targetBytes: 2048, maxRooms: 4 })
  assert.equal(trimOk?.ok, true)
  rejectNextTrim = true
  const trimFail = await h.rt.trimMemory({ maxRooms: 1 })
  assert.equal(trimFail?.ok, false)
  assert.equal(trimFail?.reason, 'transport_error')
  assert.equal(h.rt.getNextRuntimeLifecycleState()?.phase, 'running')

  // Shutdown disposes lifecycle and unsubscribes power listener.
  await h.rt.shutdown('test_done')
  assert.equal(unsubscribed, true)
  assert.equal(app.listenerCount('browser-window-focus'), 0)
  assert.equal(app.listenerCount('render-process-gone'), 0)
  assert.equal(app.listenerCount('child-process-gone'), 0)
  assert.equal(h.rt.getNextRuntimeLifecycleState(), null)
})

void test('managed Next host disposes old lifecycle and rebinds on instance/epoch respawn', async (t) => {
  const clock = createLifecycleTestTimers()
  const requests = []
  const aborted = []
  let readyPid = 9301
  let spawnSeq = 0
  const alivePids = new Set()

  const h = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true },
    autoShutdown: false,
    runtimeOptions: {
      isPidAlive: (pid) => alivePids.has(pid),
      discoverEndpoint: () => ({
        status: 'absent',
        dataDir: '/tmp/lody-respawn-next',
        metadataPath: '/tmp/lody-respawn-next/app-server.json'
      }),
      spawnAppServer: async () => {
        spawnSeq += 1
        const pid = 9300 + spawnSeq
        readyPid = pid
        alivePids.add(pid)
        return {
          hostSecret: `sec-${spawnSeq}`,
          pid,
          stop: async () => {
            alivePids.delete(pid)
          }
        }
      },
      waitForServerReady: async () => ({
        status: 'ready',
        source: 'metadata',
        dataDir: '/tmp/lody-respawn-next',
        endpoint: `unix:///tmp/lody-respawn-next/app-server-${spawnSeq}.sock`,
        ipcPath: `/tmp/lody-respawn-next/app-server-${spawnSeq}.sock`,
        metadata: { pid: readyPid, version: '0.121.0' }
      }),
      subscribePowerLifecycle: () => () => {},
      lifecycleTimers: clock.timers,
      lifecycleNetworkDebounceMs: 10
    },
    createHostControl: (hostOpts, id) => ({
      isConnected: true,
      isNextHostNegotiated: true,
      serverInstanceId: `srv-respawn-${id}`,
      connectionEpoch: id,
      connect: async () => ({
        serverInstanceId: `srv-respawn-${id}`,
        connectionEpoch: id,
        assignedConnectionId: `c-${id}`,
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({
          running: true,
          state: 'running',
          connectionEpoch: id,
          activeAgentTurns: 0,
          pid: 9300 + id
        }),
        setEnabled: async () => ({ running: true, state: 'running', connectionEpoch: id })
      },
      mintUiToken: async () => ({ uiToken: `tok-${id}` }),
      request: (method, params, options) => {
        requests.push({ id, method, params })
        if (id === 1 && method === 'runtime/trimMemory') {
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener(
              'abort',
              () => {
                aborted.push({ id, method })
                reject(new Error('aborted'))
              },
              { once: true }
            )
          })
        }
        return Promise.resolve({
          instanceId: params.instanceId,
          connectionEpoch: params.connectionEpoch,
          seq: params.seq,
          trimmedRooms: 1,
          trimmedBytes: 128,
          pendingWritesPreserved: true
        })
      },
      close: () => {}
    })
  })

  try {
    assert.equal(await h.rt.start(), true)
    assert.deepEqual(structuredClone(h.rt.getNextRuntimeLifecycleState()), {
      instanceId: 'srv-respawn-1',
      epoch: 1,
      phase: 'running'
    })

    // Start an in-flight trimMemory on instance 1, then trigger host disconnect + respawn.
    const inflight = h.rt.trimMemory({ maxRooms: 2 })
    await flushMicrotasks()
    alivePids.delete(9301)
    h.hosts[0].opts.onDisconnected?.('socket_lost')
    assert.equal(await inflight.then((r) => r?.reason), 'disposed')
    assert.deepEqual(aborted, [{ id: 1, method: 'runtime/trimMemory' }])

    // Wait for coordinated respawn to bind instance 2.
    assert.equal((await h.rt.retryBridgeRecovery()).ok, true)
    assert.deepEqual(structuredClone(h.rt.getNextRuntimeLifecycleState()), {
      instanceId: 'srv-respawn-2',
      epoch: 2,
      phase: 'running'
    })

    const nextTrim = await h.rt.trimMemory({ maxRooms: 1 })
    assert.equal(nextTrim?.ok, true)
    assert.equal(requests.at(-1)?.id, 2)
    assert.equal(requests.at(-1)?.params.instanceId, 'srv-respawn-2')
    assert.equal(requests.at(-1)?.params.connectionEpoch, 2)
  } finally {
    await h.rt.shutdown('test_done')
  }
})

void test('AppServerHostControl desktopNextManaged enforces capability handshake and agent/* contract', async (t) => {
  const net = await import('node:net')
  const {
    APP_PROTOCOL_VERSION,
    JSONRPC_VERSION,
    METHOD_INITIALIZE,
    METHOD_INITIALIZED,
    METHOD_DAEMON_START,
    METHOD_DAEMON_STATUS,
    WireFrameReassembler,
    WireFrameStreamDecoder,
    encodeWireFrame,
    encodeWireText,
    splitIntoWireChunks
  } = await import('@lody/shared/app-server-wire')

  const dir = await mkdtemp(join(tmpdir(), 'lody-next-host-contract-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sockPath = join(dir, 'host.sock')

  let echoCap = false
  let epoch = 10
  let forceEpochZero = false
  let seenInitCaps = []
  const seenRpcs = []
  const sockets = new Set()
  let returnWrongSeq = false
  let omitMirrorFlag = false

  const server = net.createServer((sock) => {
    let nextSeq = 1
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
    const decoder = new WireFrameStreamDecoder()
    const reassembler = new WireFrameReassembler()
    const reply = (id, result) => {
      const body = encodeWireText(JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, result }))
      for (const frame of splitIntoWireChunks({
        kind: 'rpc_json',
        streamId: 0,
        ackId: 0,
        payload: body,
        nextSeq: () => nextSeq++
      })) {
        sock.write(encodeWireFrame(frame))
      }
    }
    sock.on('data', (chunk) => {
      for (const frame of decoder.pushChunk(chunk)) {
        const msg = reassembler.push(frame)
        if (!msg || msg.kind !== 'rpc_json') continue
        const req = JSON.parse(new TextDecoder().decode(msg.payload))
        seenRpcs.push({ method: req.method, params: req.params })
        if (req.method === METHOD_INITIALIZE) {
          seenInitCaps = req.params.capabilities ?? []
          epoch += 1
          reply(req.id, {
            protocolVersion: APP_PROTOCOL_VERSION,
            serverName: 'lody-app-server',
            serverVersion: '0.121.0',
            role: 'desktop_host',
            serverInstanceId: 'srv-next-cap',
            connectionEpoch: forceEpochZero ? 0 : epoch,
            assignedConnectionId: `conn-${epoch}`,
            capabilities: echoCap ? ['wire_v1', 'desktop-next-host-v1'] : ['wire_v1']
          })
        } else if (req.method === METHOD_INITIALIZED) {
          // notification
        } else if (req.method === METHOD_DAEMON_START || req.method === METHOD_DAEMON_STATUS) {
          reply(req.id, { running: true, state: 'running', connectionEpoch: epoch, pid: 9401 })
        } else if (
          req.method === 'agent/start' ||
          req.method === 'agent/stop' ||
          req.method === 'agent/restart' ||
          req.method === 'agent/status'
        ) {
          const isStop = req.method === 'agent/stop'
          reply(req.id, {
            serverInstanceId: 'srv-next-cap',
            connectionEpoch: epoch,
            ...(req.method === 'agent/status'
              ? {}
              : { seq: returnWrongSeq ? req.params.seq + 99 : req.params.seq }),
            enabled: !isStop,
            state: isStop ? 'stopped' : 'running',
            activeAgentTurns: 0,
            machineId: 'm-1',
            cloudSyncActive: !isStop,
            connectedWorkspaces: [{ id: 'ws-1', name: 'One' }],
            ...(omitMirrorFlag ? {} : { sorbetMirrorActive: false }),
            e2eeGatewayActive: false
          })
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(sockPath, resolve))
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })

  // Without echoed capability, managed Next refuses agent/* and never falls back to agentSubsystem/*.
  const unnegotiated = new AppServerHostControl({
    endpoint: `unix://${sockPath}`,
    hostSecret: 'sec-cap',
    desktopNextManaged: true
  })
  await unnegotiated.connect()
  assert.ok(seenInitCaps.includes('desktop-next-host-v1'))
  assert.equal(unnegotiated.isNextHostNegotiated, false)
  await assert.rejects(() => unnegotiated.mintUiToken(), /desktop_next_host_capability_missing/)
  await assert.rejects(
    () => unnegotiated.agentSubsystem.enable(),
    /desktop_next_host_capability_missing/
  )
  assert.equal(
    seenRpcs.some((r) => r.method.startsWith('agentSubsystem/')),
    false
  )
  unnegotiated.close()

  // With echoed capability, agent/* uses strict binding, monotonic per-epoch seq, and rejects bad params.
  echoCap = true
  seenRpcs.length = 0
  const disconnected = Promise.withResolvers()
  const host = new AppServerHostControl({
    endpoint: `unix://${sockPath}`,
    hostSecret: 'sec-cap',
    onDisconnected: disconnected.resolve,
    desktopNextManaged: true
  })
  t.after(() => host.close())
  await host.connect()
  const ep1 = host.connectionEpoch
  assert.equal(host.isNextHostNegotiated, true)

  await assert.rejects(
    () => host.agentSubsystem.disable({ drainTimeoutMs: -1 }),
    /desktop_next_agent_invalid_drain_timeout/
  )
  await assert.rejects(
    () => host.agentSubsystem.restart({ drainTimeoutMs: 60_001 }),
    /desktop_next_agent_invalid_drain_timeout/
  )

  // daemon/start retains workspaceId/readOnlyOffline/accountId; agent/start excludes all three.
  const started = await host.agentSubsystem.enable({
    workspaceId: 'ws-1',
    readOnlyOffline: true,
    accountId: 'acct-1'
  })
  assert.equal(started.running, true)
  assert.equal(started.machineId, 'm-1')
  assert.equal(started.sorbetMirrorActive, false)
  assert.equal(started.e2eeGatewayActive, false)
  assert.deepEqual(seenRpcs.find((r) => r.method === METHOD_DAEMON_START)?.params, {
    workspaceId: 'ws-1',
    readOnlyOffline: true,
    accountId: 'acct-1'
  })
  assert.deepEqual(seenRpcs.find((r) => r.method === 'agent/start')?.params, {
    serverInstanceId: 'srv-next-cap',
    connectionEpoch: ep1,
    seq: 1
  })

  const stopped = await host.agentSubsystem.disable({ drainTimeoutMs: 500 })
  assert.equal(stopped.stopped, true)
  assert.deepEqual(seenRpcs.find((r) => r.method === 'agent/stop')?.params, {
    serverInstanceId: 'srv-next-cap',
    connectionEpoch: ep1,
    seq: 2,
    drainTimeoutMs: 500
  })

  const restarted = await host.agentSubsystem.restart({ drainTimeoutMs: 250 })
  assert.equal(restarted.running, true)
  assert.deepEqual(seenRpcs.find((r) => r.method === 'agent/restart')?.params, {
    serverInstanceId: 'srv-next-cap',
    connectionEpoch: ep1,
    seq: 3,
    drainTimeoutMs: 250
  })

  const status = await host.agentSubsystem.status()
  assert.equal(status.activeAgentTurns, 0)
  assert.deepEqual(seenRpcs.find((r) => r.method === 'agent/status')?.params, {
    serverInstanceId: 'srv-next-cap',
    connectionEpoch: ep1
  })

  returnWrongSeq = true
  await assert.rejects(
    () => host.agentSubsystem.disable(),
    /desktop_next_agent_response_unconfirmed/
  )
  returnWrongSeq = false

  omitMirrorFlag = true
  await assert.rejects(
    () => host.agentSubsystem.status(),
    /desktop_next_agent_response_unconfirmed/
  )
  omitMirrorFlag = false

  // connectionEpoch: 0 must not negotiate desktop-next-host-v1.
  forceEpochZero = true
  const zeroHost = new AppServerHostControl({
    endpoint: `unix://${sockPath}`,
    hostSecret: 'sec-cap',
    desktopNextManaged: true
  })
  t.after(() => zeroHost.close())
  await zeroHost.connect()
  assert.equal(zeroHost.isNextHostNegotiated, false)
  zeroHost.close()
  forceEpochZero = false

  // The original control must reject an old epoch and accept a fresh epoch on the same PID.
  for (const socket of sockets) socket.destroy()
  await disconnected.promise
  await assert.rejects(() => host.mintUiToken(), /desktop_next_host_capability_missing/)
  epoch = ep1 - 1
  await assert.rejects(() => host.connect(), /stale_desktop_host_binding/)
  assert.equal(host.isNextHostNegotiated, false)
  await host.connect()
  assert.ok(host.connectionEpoch > ep1)
  seenRpcs.length = 0
  await host.agentSubsystem.enable()
  assert.deepEqual(seenRpcs.find((r) => r.method === 'agent/start')?.params, {
    serverInstanceId: 'srv-next-cap',
    connectionEpoch: host.connectionEpoch,
    seq: 1
  })
})

void test('managed Next host refuses startup without the negotiated capability', async (t) => {
  const requests = []
  const h = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true },
    runtimeOptions: {
      discoverEndpoint: () => ({
        status: 'absent',
        dataDir: '/tmp/lody-unneg-next',
        metadataPath: '/tmp/lody-unneg-next/app-server.json'
      }),
      spawnAppServer: async () => ({
        hostSecret: 'sec-unneg',
        pid: 9501,
        stop: async () => {}
      }),
      waitForServerReady: async () => ({
        status: 'ready',
        source: 'metadata',
        dataDir: '/tmp/lody-unneg-next',
        endpoint: 'unix:///tmp/lody-unneg-next/app-server.sock',
        ipcPath: '/tmp/lody-unneg-next/app-server.sock',
        metadata: { pid: 9501, version: '0.121.0' }
      })
    },
    createHostControl: () => ({
      isConnected: true,
      isNextHostNegotiated: false,
      connect: async () => ({
        serverInstanceId: 'srv-unneg',
        connectionEpoch: 1,
        assignedConnectionId: 'c-1',
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({ running: false, state: 'stopped', connectionEpoch: 1 }),
        setEnabled: async () => ({ running: false, state: 'stopped', connectionEpoch: 1 })
      },
      mintUiToken: async () => ({ uiToken: 'tok-unneg' }),
      request: async (method, params) => {
        requests.push({ method, params })
        return {}
      },
      close: () => {}
    })
  })

  assert.equal(await h.rt.start(), false)
  assert.equal(h.rt.isHostControlActive, false)
  assert.equal(h.rt.getNextRuntimeLifecycleState(), null)
  assert.equal(await h.rt.notifyNetworkChanged(false), null)
  assert.equal(await h.rt.trimMemory({ maxRooms: 1 }), null)
  assert.deepEqual(requests, [])
})

void test('agent/start and agent/restart stop immediately when preference closes and fence late results', async (t) => {
  let autoStart = true
  let currentIdentity = { userId: 'user-1', generation: 1 }
  let resolveStart = null
  let resolveRestart = null
  let resolveStatus = null
  const ops = []

  const h = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true },
    runtimeOptions: {
      authService: {
        getCachedSessionIdentity: () => currentIdentity,
        subscribeCachedSessionIdentity: () => () => {}
      },
      discoverEndpoint: () => ({
        status: 'absent',
        dataDir: '/tmp/lody-pref-fence',
        metadataPath: '/tmp/lody-pref-fence/app-server.json'
      }),
      spawnAppServer: async () => ({
        hostSecret: 'sec-pref',
        pid: 9601,
        stop: async () => {}
      }),
      waitForServerReady: async () => ({
        status: 'ready',
        source: 'metadata',
        dataDir: '/tmp/lody-pref-fence',
        endpoint: 'unix:///tmp/lody-pref-fence/app-server.sock',
        ipcPath: '/tmp/lody-pref-fence/app-server.sock',
        metadata: { pid: 9601, version: '0.121.0' }
      })
    },
    createHostControl: () => ({
      isConnected: true,
      isNextHostNegotiated: true,
      serverInstanceId: 'srv-pref',
      connectionEpoch: 5,
      connect: async () => ({
        serverInstanceId: 'srv-pref',
        connectionEpoch: 5,
        assignedConnectionId: 'c-5',
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: () =>
          new Promise((resolve) => {
            ops.push('status')
            resolveStatus = resolve
          }),
        restart: () =>
          new Promise((resolve) => {
            ops.push('restart')
            resolveRestart = resolve
          }),
        setEnabled: (enabled) => {
          ops.push(enabled ? 'start' : 'stop')
          if (enabled) {
            return new Promise((resolve) => {
              resolveStart = resolve
            })
          }
          return Promise.resolve({ stopped: true, message: 'stopped' })
        }
      },
      mintUiToken: async () => ({ uiToken: 'tok-pref' }),
      request: async () => ({}),
      close: () => {}
    })
  })

  assert.equal(await h.rt.start(), true)

  // 1. Preference flips OFF while agent/start is in flight -> immediate stop.
  const startP = h.rt.setAgentSubsystemEnabled(true, undefined, () => autoStart)
  await flushMicrotasks()
  autoStart = false
  resolveStart({ running: true, state: 'running', connectionEpoch: 5, cloudSyncActive: true })
  assert.equal(await startP, null)
  assert.deepEqual(ops, ['start', 'stop'])
  assert.equal(
    h.rt.getAgentSubsystemCliState({ localAgentEnabled: false, preventSleepEnabled: false }).phase,
    'stopped'
  )

  // 2. Preference flips OFF while agent/restart is in flight -> immediate stop.
  ops.length = 0
  autoStart = true
  const restartP = h.rt.restartAgentSubsystem(() => autoStart)
  await flushMicrotasks()
  autoStart = false
  resolveRestart({ running: true, state: 'running', connectionEpoch: 5, cloudSyncActive: true })
  await restartP
  assert.deepEqual(ops, ['restart', 'stop'])
  assert.equal(
    h.rt.getAgentSubsystemCliState({ localAgentEnabled: false, preventSleepEnabled: false }).phase,
    'stopped'
  )

  // 3. Late agent/status result after user switch must not tamper with new user's state.
  const statusP = h.rt.refreshAgentSubsystemStatus()
  await flushMicrotasks()
  currentIdentity = { userId: 'user-2', generation: 2 }
  resolveStatus({ running: true, state: 'running', connectionEpoch: 5, machineId: 'old-user-m' })
  await statusP
  assert.equal(
    h.rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: false }).phase,
    'stopped'
  )
})

void test('reconnecting to suspended negotiated host runs runtime/resume before daemon/start and stop supersedes queued start', async (t) => {
  const clock = createLifecycleTestTimers()
  const order = []
  let emitPower = null
  let connected = true
  let epoch = 1
  let resolveSlowStop = null
  let stopped = false
  let listening = true

  const h = await createRuntimeHarness(t, {
    loaderOptions: { nextBuild: true },
    runtimeOptions: {
      isPidAlive: () => !stopped,
      probeEndpoint: async () => ({ status: listening ? 'listening' : 'not_listening' }),
      discoverEndpoint: () => ({
        status: 'absent',
        dataDir: '/tmp/lody-resume-order',
        metadataPath: '/tmp/lody-resume-order/app-server.json'
      }),
      spawnAppServer: async () => ({
        hostSecret: 'sec-order',
        pid: 9701,
        stop: async () => {
          stopped = true
        }
      }),
      waitForServerReady: async () => ({
        status: 'ready',
        source: 'metadata',
        dataDir: '/tmp/lody-resume-order',
        endpoint: 'unix:///tmp/lody-resume-order/app-server.sock',
        ipcPath: '/tmp/lody-resume-order/app-server.sock',
        metadata: { pid: 9701, version: '0.121.0' }
      }),
      subscribePowerLifecycle: (listener) => {
        emitPower = listener
        return () => {
          emitPower = null
        }
      },
      lifecycleTimers: clock.timers
    },
    createHostControl: (hostOpts) => ({
      get isConnected() {
        return connected
      },
      isNextHostNegotiated: true,
      get serverInstanceId() {
        return 'srv-order'
      },
      get connectionEpoch() {
        return epoch
      },
      connect: async () => {
        if (!listening) throw new Error('ipc_unavailable')
        connected = true
        epoch += 1
        return {
          serverInstanceId: 'srv-order',
          connectionEpoch: epoch,
          assignedConnectionId: `c-${epoch}`,
          serverVersion: '0.121.0'
        }
      },
      startDaemon: async () => {
        order.push('daemon/start')
        return { running: true, state: 'running', connectionEpoch: epoch, pid: 9701 }
      },
      agentSubsystem: {
        status: async () => ({
          running: false,
          state: 'stopped',
          connectionEpoch: epoch,
          activeAgentTurns: 0,
          cloudSyncActive: false,
          sorbetMirrorActive: false,
          e2eeGatewayActive: false,
          connectedWorkspaces: [],
          pid: 9701
        }),
        setEnabled: (enabled) => {
          order.push(enabled ? 'agent/start' : 'agent/stop')
          if (!enabled && resolveSlowStop) {
            const done = resolveSlowStop
            resolveSlowStop = null
            return new Promise((resolve) => done(resolve))
          }
          return Promise.resolve(
            enabled
              ? { running: true, state: 'running', connectionEpoch: epoch, cloudSyncActive: false }
              : { stopped: true, message: 'stopped' }
          )
        }
      },
      mintUiToken: async () => ({ uiToken: 'tok-order' }),
      request: async (method, params) => {
        order.push(`${method}@${params.connectionEpoch}`)
        if (method === 'runtime/suspend') {
          return {
            instanceId: params.instanceId,
            connectionEpoch: params.connectionEpoch,
            seq: params.seq,
            suspended: true,
            documentLockReleased: true,
            encryptedLockReleased: true
          }
        }
        if (method === 'runtime/resume') {
          return {
            instanceId: params.instanceId,
            connectionEpoch: params.connectionEpoch,
            seq: params.seq,
            resumed: true,
            identityVerified: true,
            permissionsVerified: true,
            observationsVerified: true
          }
        }
        throw new Error(`unexpected ${method}`)
      },
      close: () => {},
      _triggerDisconnect: () => {
        connected = false
        hostOpts.onDisconnected?.('socket_lost')
      }
    })
  })

  assert.equal(await h.rt.start(), true)
  emitPower({ kind: 'sleep', at: 10, raw: 'suspend' })
  await flushMicrotasks()
  assert.equal(h.rt.getNextRuntimeLifecycleState()?.phase, 'suspended')

  // Disconnect while suspended, then reconnect in-place to the same instanceId (new epoch).
  order.length = 0
  listening = false
  h.hosts[0].host._triggerDisconnect()
  assert.equal((await h.rt.retryBridgeRecovery()).ok, false)
  assert.equal(stopped, false, 'an unavailable IPC endpoint does not prove the writer exited')
  listening = true
  assert.equal((await h.rt.retryBridgeRecovery()).ok, true)
  const resumeIdx = order.indexOf(`runtime/resume@${epoch}`)
  const daemonIdx = order.indexOf('daemon/start')
  assert.ok(resumeIdx >= 0, `expected runtime/resume@${epoch} in ${JSON.stringify(order)}`)
  assert.ok(
    daemonIdx > resumeIdx,
    `runtime/resume must precede daemon/start: ${JSON.stringify(order)}`
  )

  // Queued stop supersedes a queued start within the same epoch.
  order.length = 0
  let finishFirstStop = null
  resolveSlowStop = (resolve) => {
    finishFirstStop = () => resolve({ stopped: true, message: 'stopped' })
  }
  const firstStop = h.rt.setAgentSubsystemEnabled(false)
  const queuedStart = h.rt.setAgentSubsystemEnabled(true)
  const newerStop = h.rt.setAgentSubsystemEnabled(false)
  await flushMicrotasks()
  finishFirstStop()
  await Promise.all([firstStop, queuedStart, newerStop])
  assert.equal(await queuedStart, null)
  assert.equal(order.includes('agent/start'), false)

  h.hosts[0].opts.onPreempted({ reason: 'new_owner' })
  await h.rt.shutdown('app_quit')
  assert.equal(stopped, false, 'a superseded owner cannot terminate its former child')
})

void test('reclaims orphaned desktop-spawned lody-app-server after Electron SIGKILL without affecting unrelated servers', async (t) => {
  const dataDir = '/tmp/lody-orphan-data'
  const orphanPid = 4242
  const spawnedPid = 4343

  // 1. Confirmed orphan (ppid=1, matching flags and data-dir) -> SIGTERM then respawn.
  {
    const signals = []
    let orphanAlive = true
    let spawnCount = 0
    let currentMetaPid = orphanPid
    const h = await createRuntimeHarness(t, {
      runtimeOptions: {
        discoverEndpoint: () =>
          currentMetaPid === orphanPid
            ? {
                status: 'ready',
                source: 'metadata',
                dataDir,
                endpoint: `unix://${dataDir}/run/app-server.sock`,
                ipcPath: `${dataDir}/run/app-server.sock`,
                metadata: { pid: orphanPid, version: '0.121.0' }
              }
            : {
                status: 'ready',
                source: 'metadata',
                dataDir,
                endpoint: `unix://${dataDir}/run/app-server.sock`,
                ipcPath: `${dataDir}/run/app-server.sock`,
                metadata: { pid: spawnedPid, version: '0.121.0' }
              },
        isPidAlive: (pid) => (pid === orphanPid ? orphanAlive : true),
        probeEndpoint: async () => ({ status: 'reachable' }),
        inspectProcess: (pid) =>
          pid === orphanPid
            ? {
                pid: orphanPid,
                ppid: 1,
                executable: '/opt/lody/lody-app-server',
                args: [
                  '/opt/lody/lody-app-server',
                  'serve',
                  '--host-secret-stdin',
                  '--defer-agent-subsystem',
                  '--data-dir',
                  dataDir
                ]
              }
            : null,
        signalProcess: (pid, signal) => {
          signals.push({ pid, signal })
          if (pid === orphanPid && signal === 'SIGTERM') orphanAlive = false
        },
        spawnAppServer: async () => {
          spawnCount += 1
          currentMetaPid = spawnedPid
          return { pid: spawnedPid, hostSecret: 'fresh-after-orphan', stop: async () => {} }
        }
      }
    })
    assert.equal(await h.rt.start(), true)
    assert.deepEqual(signals, [{ pid: orphanPid, signal: 'SIGTERM' }])
    assert.equal(spawnCount, 1)
    assert.equal(h.rt.getStatus().ownership, 'spawned')
    assert.equal(h.hosts[0].opts.hostSecret, 'fresh-after-orphan')
    await h.rt.shutdown('test_done')
  }

  // 2. Confirmed orphan under systemd subreaper ignoring SIGTERM -> escalates to SIGKILL.
  {
    const signals = []
    let orphanAlive = true
    let currentMetaPid = orphanPid
    const h = await createRuntimeHarness(t, {
      runtimeOptions: {
        shutdownHandoffTimeoutMs: 40,
        discoverEndpoint: () => ({
          status: 'ready',
          source: 'metadata',
          dataDir,
          endpoint: `unix://${dataDir}/run/app-server.sock`,
          ipcPath: `${dataDir}/run/app-server.sock`,
          metadata: { pid: currentMetaPid, version: '0.121.0' }
        }),
        isPidAlive: (pid) => (pid === orphanPid ? orphanAlive : true),
        probeEndpoint: async () => ({ status: 'reachable' }),
        inspectProcess: (pid) =>
          pid === orphanPid
            ? {
                pid: orphanPid,
                ppid: 42,
                executable: '/opt/lody/lody-app-server (deleted)',
                args: [
                  '/opt/lody/lody-app-server',
                  'serve',
                  '--host-secret-stdin',
                  '--defer-agent-subsystem',
                  `--data-dir=${dataDir}`
                ],
                parentName: '/usr/lib/systemd/systemd'
              }
            : null,
        signalProcess: (pid, signal) => {
          signals.push({ pid, signal })
          if (pid === orphanPid && signal === 'SIGKILL') orphanAlive = false
        },
        spawnAppServer: async () => {
          currentMetaPid = spawnedPid
          return { pid: spawnedPid, hostSecret: 'fresh-after-kill', stop: async () => {} }
        }
      }
    })
    assert.equal(await h.rt.start(), true)
    assert.deepEqual(signals, [
      { pid: orphanPid, signal: 'SIGTERM' },
      { pid: orphanPid, signal: 'SIGKILL' }
    ])
    assert.equal(h.rt.getStatus().ownership, 'spawned')
    await h.rt.shutdown('test_done')
  }

  // 3. Refuses to signal standalone CLI, different data-dir, reused PID, live desktop parent, or env endpoint.
  const refusals = [
    {
      name: 'standalone CLI server without desktop flags',
      source: 'metadata',
      info: {
        pid: orphanPid,
        ppid: 1,
        executable: '/usr/local/bin/lody-app-server',
        args: ['/usr/local/bin/lody-app-server', 'serve', '--data-dir', dataDir]
      }
    },
    {
      name: 'other data-dir desktop server',
      source: 'metadata',
      info: {
        pid: orphanPid,
        ppid: 1,
        executable: '/opt/lody/lody-app-server',
        args: [
          '/opt/lody/lody-app-server',
          'serve',
          '--host-secret-stdin',
          '--defer-agent-subsystem',
          '--data-dir',
          '/tmp/other-lody-profile'
        ]
      }
    },
    {
      name: 'reused PID',
      source: 'metadata',
      info: {
        pid: orphanPid,
        ppid: 1,
        executable: '/usr/bin/python3',
        args: [
          'python3',
          'serve',
          '--host-secret-stdin',
          '--defer-agent-subsystem',
          '--data-dir',
          dataDir
        ]
      }
    },
    {
      name: 'live second desktop parent',
      source: 'metadata',
      info: {
        pid: orphanPid,
        ppid: 999,
        executable: '/opt/lody/lody-app-server',
        args: [
          '/opt/lody/lody-app-server',
          'serve',
          '--host-secret-stdin',
          '--defer-agent-subsystem',
          '--data-dir',
          dataDir
        ],
        parentName: '/Applications/Lody.app/Contents/MacOS/Lody'
      }
    },
    {
      name: 'env-discovered endpoint',
      source: 'env',
      info: {
        pid: orphanPid,
        ppid: 1,
        executable: '/opt/lody/lody-app-server',
        args: [
          '/opt/lody/lody-app-server',
          'serve',
          '--host-secret-stdin',
          '--defer-agent-subsystem',
          '--data-dir',
          dataDir
        ]
      }
    }
  ]

  for (const scenario of refusals) {
    const signals = []
    const h = await createRuntimeHarness(t, {
      runtimeOptions: {
        discoverEndpoint: () => ({
          status: 'ready',
          source: scenario.source,
          dataDir,
          endpoint: `unix://${dataDir}/run/app-server.sock`,
          ipcPath: `${dataDir}/run/app-server.sock`,
          metadata: { pid: orphanPid, version: '0.121.0' }
        }),
        isPidAlive: () => true,
        probeEndpoint: async () => ({ status: 'reachable' }),
        inspectProcess: () => scenario.info,
        signalProcess: (pid, signal) => signals.push({ pid, signal }),
        spawnAppServer: () => assert.fail(`must not spawn for ${scenario.name}`)
      }
    })
    assert.equal(await h.rt.start(), false, scenario.name)
    assert.deepEqual(signals, [], scenario.name)
    await h.rt.shutdown('test_done')
  }

  // 4. macOS commandLine matching handles spaces in --data-dir.
  {
    const spacedDir = '/Users/Alice Smith/Library/Application Support/Lody'
    const mods = await loadRuntimeModules()
    assert.equal(
      mods.runtime.isConfirmedOrphanedDesktopAppServer(
        {
          pid: orphanPid,
          ppid: 1,
          executable: '/Applications/Lody.app/Contents/Resources/lody-app-server',
          commandLine: `/Applications/Lody.app/Contents/Resources/lody-app-server serve --host-secret-stdin --defer-agent-subsystem --data-dir ${spacedDir}`
        },
        orphanPid,
        spacedDir,
        process.pid,
        () => true
      ),
      true
    )
    assert.equal(
      mods.runtime.isConfirmedOrphanedDesktopAppServer(
        {
          pid: orphanPid,
          ppid: 1,
          executable: '/Applications/Lody.app/Contents/Resources/lody-app-server',
          commandLine: `/Applications/Lody.app/Contents/Resources/lody-app-server serve --host-secret-stdin --defer-agent-subsystem --data-dir ${spacedDir}2`
        },
        orphanPid,
        spacedDir,
        process.pid,
        () => true
      ),
      false
    )
  }
})

void test('item 51: cold-start failure surfaces banner and auto-retries with backoff until ready', async (t) => {
  let spawnAttempts = 0
  let bridgeStartAttempts = 0
  let startDaemonCalls = 0
  const recoveryStateChanges = []

  const h = await createRuntimeHarness(t, {
    fakeTimers: true,
    runtimeOptions: {
      recoveryBackoffMs: [10, 20, 40],
      isPidAlive: () => true,
      probeEndpoint: async () => ({ status: 'listening' }),
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-cold-retry' }),
      spawnAppServer: async () => {
        spawnAttempts += 1
        if (spawnAttempts === 1) {
          throw new Error('spawn_ENOENT')
        }
        return {
          hostSecret: 'secret-cold',
          pid: 9800 + spawnAttempts,
          exited: new Promise(() => {}),
          stop: async () => {}
        }
      },
      waitForServerReady: async (_timeout, expectedPid) => ({
        status: 'ready',
        source: 'metadata',
        endpoint: `unix:///tmp/lody-cold-retry-${expectedPid}.sock`,
        ipcPath: `/tmp/lody-cold-retry-${expectedPid}.sock`,
        uiToken: `ui-${expectedPid}`,
        dataDir: '/tmp/lody-cold-retry',
        metadata: { version: '0.121.0', pid: expectedPid }
      }),
      onRecoveryStateChanged: (event) => {
        recoveryStateChanges.push(event)
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {
        bridgeStartAttempts += 1
        if (bridgeStartAttempts === 1) {
          throw new Error('bridge_boot_transient')
        }
      },
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => 0,
      shutdown: async () => {}
    }),
    createHostControl: (_opts, id) => ({
      isConnected: true,
      connect: async () => ({
        serverInstanceId: `srv-cold-${id}`,
        connectionEpoch: id,
        assignedConnectionId: `c-cold-${id}`,
        serverVersion: '0.121.0'
      }),
      startDaemon: async () => {
        startDaemonCalls += 1
        if (startDaemonCalls === 1) {
          throw new Error('BUSY')
        }
        return { running: true, state: 'idle', connectionEpoch: id }
      },
      agentSubsystem: {
        status: async () => ({ running: false, state: 'stopped', connectionEpoch: id }),
        setEnabled: async () => {
          throw new Error('local agent auto-start is off')
        }
      },
      mintUiToken: async () => ({ uiToken: `tok-cold-${id}` }),
      close: () => {}
    })
  })

  // 1. Spawn fails -> stopped state exposes non-fatal recovery banner.
  assert.equal(await h.rt.start({ retryOnFailure: true }), false)
  assert.equal(h.rt.getStatus().active, false)
  assert.equal(h.rt.getStatus().recovery?.reason, 'app_server_spawn_failed')
  assert.equal(h.rt.getStatus().recovery?.fatal, false)
  assert.equal(h.rt.getStatus().recovery?.crashCount, 1)

  // 2. First retry spawns ok, fails bridge start -> attempt count advances to 2 and retries again.
  await advanceFakeTimers(t, 10)
  assert.equal(spawnAttempts, 2)
  assert.equal(bridgeStartAttempts, 1)
  assert.equal(h.rt.getStatus().recovery?.reason, 'bridge_start_failed')
  assert.equal(h.rt.getStatus().recovery?.crashCount, 2)

  // 3. Second retry succeeds and pushes null to clear the banner.
  await advanceFakeTimers(t, 20)
  assert.equal(h.rt.isActive, true)
  assert.equal(h.rt.getStatus().recovery, null)
  assert.equal(
    recoveryStateChanges.at(-1),
    null,
    'must push onRecoveryStateChanged(null) when retry succeeds'
  )

  // 4. Cold-start daemon/start BUSY failure retries automatically through shared restore path.
  await h.rt.initializeWorkspaceAndAgent(() => false)
  assert.equal(startDaemonCalls, 1)
  await advanceFakeTimers(t, 10)
  assert.equal(startDaemonCalls, 2)
  assert.equal(h.rt.getStatus().recovery, null)
  await h.rt.shutdown('test_done')
})

void test('startup review 1: non-Next fallback never auto-retries and cancelColdStartRetry stops pending timer', async (t) => {
  let spawnAttempts = 0
  const h = await createRuntimeHarness(t, {
    fakeTimers: true,
    loaderOptions: { nextBuild: false },
    runtimeOptions: {
      recoveryBackoffMs: [10, 20, 40],
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-no-dual-backend' }),
      spawnAppServer: async () => {
        spawnAttempts += 1
        throw new Error('spawn_ENOENT')
      }
    }
  })

  // Explicit opt-out for legacy fallback must never schedule a retry behind cliService.autoStart().
  assert.equal(await h.rt.start({ retryOnFailure: false }), false)
  await advanceFakeTimers(t, 60_000, 1000)
  assert.equal(spawnAttempts, 1, 'retryOnFailure=false must not auto-retry')

  // Default start on non-Next build also opts out to prevent dual backends.
  assert.equal(await h.rt.start(), false)
  await advanceFakeTimers(t, 60_000, 1000)
  assert.equal(spawnAttempts, 2, 'default non-Next start must not auto-retry')

  // Explicit cancelColdStartRetry cancels an already-scheduled retry.
  assert.equal(await h.rt.start({ retryOnFailure: true }), false)
  assert.equal(spawnAttempts, 3)
  h.rt.cancelColdStartRetry()
  await advanceFakeTimers(t, 60_000, 1000)
  assert.equal(spawnAttempts, 3, 'cancelColdStartRetry must prevent further spawn attempts')
  await h.rt.shutdown('test_done')
})

void test('startup review 2: starting state keeps previous failure and emits null on success or shutdown', async (t) => {
  let spawnAttempts = 0
  let releaseSecondSpawn = null
  let resolveSecondSpawnStarted = null
  const secondSpawnStarted = new Promise((resolve) => {
    resolveSecondSpawnStarted = resolve
  })
  const recoveryStateChanges = []

  const h = await createRuntimeHarness(t, {
    fakeTimers: true,
    loaderOptions: { nextBuild: true },
    runtimeOptions: {
      recoveryBackoffMs: [10, 20, 40],
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-banner-clear' }),
      spawnAppServer: async () => {
        spawnAttempts += 1
        if (spawnAttempts === 1) {
          throw new Error('first_spawn_failed')
        }
        if (spawnAttempts === 2) {
          resolveSecondSpawnStarted()
          await new Promise((resolve) => {
            releaseSecondSpawn = resolve
          })
          return {
            hostSecret: 'sec-2',
            pid: 9902,
            exited: new Promise(() => {}),
            stop: async () => {}
          }
        }
        if (spawnAttempts === 3) {
          throw new Error('third_spawn_failed')
        }
        await new Promise(() => {})
      },
      waitForServerReady: async (_timeout, expectedPid) => ({
        status: 'ready',
        source: 'metadata',
        endpoint: `unix:///tmp/lody-banner-clear-${expectedPid}.sock`,
        ipcPath: `/tmp/lody-banner-clear-${expectedPid}.sock`,
        uiToken: `ui-${expectedPid}`,
        dataDir: '/tmp/lody-banner-clear',
        metadata: { version: '0.121.0', pid: expectedPid }
      }),
      onRecoveryStateChanged: (event) => {
        recoveryStateChanges.push(event)
      }
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => 0,
      shutdown: async () => {}
    }),
    createHostControl: (_opts, id) => ({
      isConnected: true,
      isNextHostNegotiated: true,
      connect: async () => ({
        serverInstanceId: `srv-b-${id}`,
        connectionEpoch: id,
        assignedConnectionId: `c-b-${id}`,
        serverVersion: '0.121.0'
      }),
      agentSubsystem: {
        status: async () => ({ running: false, state: 'stopped', connectionEpoch: id }),
        setEnabled: async () => ({ running: false, state: 'stopped', connectionEpoch: id })
      },
      mintUiToken: async () => ({ uiToken: `tok-b-${id}` }),
      close: () => {}
    })
  })

  // First start fails -> banner emitted.
  assert.equal(await h.rt.start({ retryOnFailure: true }), false)
  assert.equal(recoveryStateChanges.at(-1)?.reason, 'app_server_spawn_failed')

  // Retry enters 'starting'; previous failure stays visible while retry is in flight.
  const retryPromise = h.rt.start({ retryOnFailure: true })
  await secondSpawnStarted
  assert.equal(h.rt.getStatus().recovery?.reason, 'app_server_spawn_failed')
  assert.ok(releaseSecondSpawn, 'second spawn should be pending')
  releaseSecondSpawn()
  assert.equal(await retryPromise, true)
  assert.equal(h.rt.getStatus().recovery, null)
  assert.equal(
    recoveryStateChanges.at(-1),
    null,
    'must emit onRecoveryStateChanged(null) after retry succeeds from starting state'
  )

  // Reset and verify shutdown() while 'starting' after a failure also emits null.
  await h.rt.shutdown('reset')
  recoveryStateChanges.length = 0
  assert.equal(await h.rt.start({ retryOnFailure: true }), false)
  assert.equal(recoveryStateChanges.at(-1)?.reason, 'app_server_spawn_failed')
  const pendingShutdownStart = h.rt.start({ retryOnFailure: true })
  await Promise.resolve()
  await h.rt.shutdown('app_quit')
  await pendingShutdownStart.catch(() => false)
  assert.equal(
    recoveryStateChanges.at(-1),
    null,
    'must emit onRecoveryStateChanged(null) when shutting down during starting retry'
  )
})

void test('startup review 3: exponential backoff grows to 30s and same-reason banner pushes once', async (t) => {
  const { runtime } = await loadRuntimeModules()
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => runtime.computeRetryBackoffMs(n, [250, 1000, 3000])),
    [250, 1000, 3000, 6000, 12000, 24000, 30000, 30000]
  )

  let spawnAttempts = 0
  const recoveryRequiredEvents = []
  const recoveryStateChanges = []
  const h = await createRuntimeHarness(t, {
    fakeTimers: true,
    loaderOptions: { nextBuild: true },
    runtimeOptions: {
      recoveryBackoffMs: [250, 1000, 3000],
      discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-exp-backoff' }),
      spawnAppServer: async () => {
        spawnAttempts += 1
        throw new Error('spawn_ENOENT')
      },
      onRecoveryRequired: (event) => {
        recoveryRequiredEvents.push(event)
      },
      onRecoveryStateChanged: (event) => {
        recoveryStateChanges.push(event)
      }
    }
  })

  // Attempt 1 -> schedules +250ms, pushes banner once.
  assert.equal(await h.rt.start({ retryOnFailure: true }), false)
  assert.equal(spawnAttempts, 1)
  assert.equal(recoveryRequiredEvents.length, 1)
  assert.equal(recoveryStateChanges.length, 1)

  // +250ms -> attempt 2 -> schedules +1000ms.
  await advanceFakeTimers(t, 250, 250)
  assert.equal(spawnAttempts, 2)
  assert.equal(recoveryRequiredEvents.length, 1, 'same reason must only push once')
  assert.equal(recoveryStateChanges.length, 1, 'same reason must not re-push state change')

  // +1000ms -> attempt 3 -> schedules +3000ms.
  await advanceFakeTimers(t, 1000, 1000)
  assert.equal(spawnAttempts, 3)

  // +3000ms -> attempt 4 -> schedules +6000ms (must NOT fire at +3000ms!).
  await advanceFakeTimers(t, 3000, 3000)
  assert.equal(spawnAttempts, 4)
  await advanceFakeTimers(t, 3000, 3000)
  assert.equal(spawnAttempts, 4, 'backoff must grow past 3000ms to 6000ms')
  await advanceFakeTimers(t, 3000, 3000)
  assert.equal(spawnAttempts, 5, 'attempt 5 must run at +6000ms')

  // Verify eventual cap at 30_000ms.
  await advanceFakeTimers(t, 12_000, 12_000)
  assert.equal(spawnAttempts, 6)
  await advanceFakeTimers(t, 24_000, 24_000)
  assert.equal(spawnAttempts, 7)
  await advanceFakeTimers(t, 29_000, 29_000)
  assert.equal(spawnAttempts, 7, 'attempt 8 must wait full 30_000ms cap')
  await advanceFakeTimers(t, 1_000, 1_000)
  assert.equal(spawnAttempts, 8)
  assert.equal(recoveryRequiredEvents.length, 1, 'same reason stays deduped across retries')
  await h.rt.shutdown('test_done')
})
