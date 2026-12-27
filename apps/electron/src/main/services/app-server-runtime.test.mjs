import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { createAuthClient } from 'better-auth/client'
import { parseSetCookieHeader } from 'better-auth/cookies'
import Conf from 'conf'
import ts from 'typescript'
import { AppServerHostControl } from './app-server-host-control.ts'
import { createHostRequestHandlers } from './app-server-host-handlers.ts'
import { listenForDesktopHost } from './app-server-host-peer-test-helpers.mjs'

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

async function loadRuntimeModules(options = {}) {
  const [discoverySource, runtimeSource, mgrSource, hostSource] = await Promise.all([
    readFile(new URL('./app-server-discovery.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-runtime.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-bridge-manager.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-host-control.ts', import.meta.url), 'utf8')
  ])
  const [wire, sharedDiscovery, sharedPipe] = await Promise.all([
    import('@lody/shared/app-server-wire'),
    import('@lody/shared/node/app-server-discovery'),
    import('@lody/shared/node/app-server-pipe')
  ])
  const electronMock = {
    app: new EventEmitter(),
    ipcMain: new EventEmitter(),
    MessageChannelMain: class {},
    utilityProcess: { fork() {} }
  }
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
  const hostExports = transpileIntoRealm(hostSource, {
    '@lody/shared/node/app-server-discovery': sharedDiscovery,
    '@lody/shared/node/app-server-pipe': sharedPipe,
    '@lody/shared/app-server-wire': wire
  })
  const discoveryExports = transpileIntoRealm(discoverySource, {
    '@lody/shared/app-server-wire': wire,
    '@lody/shared/node/app-server-discovery': sharedDiscovery,
    '../platform': { mainPlatformKind: 'cloud' }
  })
  const runtimeExports = transpileIntoRealm(runtimeSource, {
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
    '../window-state': { productWindows: new Set() },
    './app-server-binary': await import('./app-server-binary.ts'),
    './app-server-bridge-manager': mgrExports,
    './app-server-discovery': discoveryExports,
    './app-server-host-control': hostExports,
    './native-encrypted-workspaces': {
      onNativeBridgeEpochEvent: () => () => {}
    },
    '../../shared/rust-e2ee-incompatibility':
      await import('../../shared/rust-e2ee-incompatibility.ts')
  })

  return { discovery: discoveryExports, runtime: runtimeExports, mgr: mgrExports, sharedPipe }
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

const scope = { namespace: 'workspace-a', keyId: 'host-kek' }
const plaintextKekB64 = randomBytes(32).toString('base64')

async function profile(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'host-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  return { dataDir, packaged: false, devCustody: true }
}

function keychain() {
  const key = randomBytes(32)
  return {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(value) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()])
    },
    async decryptStringAsync(blob) {
      const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
      decipher.setAuthTag(blob.subarray(-16))
      const result =
        decipher.update(blob.subarray(12, -16), undefined, 'utf8') + decipher.final('utf8')
      return { result, shouldReEncrypt: false }
    }
  }
}

void test('packaged custody survives simultaneous first wraps and reopen without replacing a damaged master', async (t) => {
  const options = { ...(await profile(t)), packaged: true, safeStorage: keychain() }
  const seal = createHostRequestHandlers(options)['host/kek-wrap']
  const requests = [scope, { ...scope, namespace: 'workspace-b' }]
  const results = await Promise.all(requests.map((p) => seal({ ...p, plaintextKekB64 })))
  const open = createHostRequestHandlers(options)['host/kek-unwrap']
  for (const [i, request] of requests.entries()) {
    assert.deepEqual(await open(request), { plaintextKekB64 })
    assert.deepEqual(await open({ ...request, ...results[i] }), { plaintextKekB64 })
  }
  const path = join(options.dataDir, 'desktop-host-v1', 'master.safe-storage')
  await writeFile(path, 'corrupt')
  await assert.rejects(open(scope), /unavailable/)
  await assert.rejects(seal({ ...scope, plaintextKekB64 }), /unavailable/)
  assert.equal(await readFile(path, 'utf8'), 'corrupt')
})

void test('packaged custody refuses dev mode even when the keychain becomes unavailable', async (t) => {
  const options = { ...(await profile(t)), packaged: true, safeStorage: keychain() }
  const handlers = createHostRequestHandlers(options)
  const request = { ...scope, plaintextKekB64 }
  const sealed = await handlers['host/kek-wrap'](request)
  options.safeStorage.isEncryptionAvailable = () => false
  await assert.rejects(handlers['host/kek-wrap'](request), /unavailable/)
  await assert.rejects(handlers['host/kek-unwrap']({ ...scope, ...sealed }), /unavailable/)
})

void test(
  'reverse RPC uses Rust DTOs, authenticates scope and rejects malformed or tampered input over UDS',
  { timeout: 10000 },
  async (t) => {
    const options = await profile(t)
    const peer = await listenForDesktopHost(options.dataDir)
    t.after(() => peer.close())
    let identity = { userId: 'account', generation: 1 }
    let token = randomBytes(32).toString('hex')
    const host = new AppServerHostControl({
      endpoint: peer.endpoint,
      hostSecret: 'test-secret',
      requestHandlers: createHostRequestHandlers({
        ...options,
        authService: {
          getCachedSessionIdentity: () => identity,
          getSessionToken: async () => token
        }
      })
    })
    t.after(() => host.close())
    await host.connect()
    const call = peer.request
    const missing = await call('host/kek-unwrap', scope)
    assert.equal(missing.error.data.code, 'not_found')
    const { result } = await call('host/kek-wrap', { ...scope, plaintextKekB64 })
    assert.deepEqual(Object.keys(result).sort(), ['keyId', 'wrappedKekB64'])
    assert.equal(result.keyId, scope.keyId)
    const { wrappedKekB64 } = result
    const blob = Buffer.from(wrappedKekB64, 'base64')
    assert.equal(blob.toString('base64'), wrappedKekB64)
    const request = { ...scope, wrappedKekB64 }
    assert.deepEqual((await call('host/kek-unwrap', request)).result, { plaintextKekB64 })
    const reopen = createHostRequestHandlers(options)['host/kek-unwrap']
    assert.deepEqual(await reopen(scope), { plaintextKekB64 })
    await assert.rejects(createHostRequestHandlers(await profile(t))['host/kek-unwrap'](request))
    blob[15] ^= 1
    for (const mutation of [
      { namespace: 'workspace-b' },
      { keyId: 'other' },
      { wrappedKekB64: blob.toString('base64') },
      { wrappedKekB64: '!' + wrappedKekB64.slice(1) },
      { aadB64: 'AAAA' }
    ]) {
      const response = await call('host/kek-unwrap', { ...request, ...mutation })
      assert.ok(response.error)
      assert.equal(response.result, undefined)
      assert.equal(response.error.data?.code, undefined)
    }
    const query = { serverId: 'lody-cloud', forceRefresh: false }
    assert.deepEqual((await call('host/auth-token', query)).result, { token, userId: 'account' })
    assert.deepEqual((await call('host/auth-token', { serverId: 'foreign' })).result, {})
    identity = { userId: null, generation: 2 }
    token = null
    assert.deepEqual((await call('host/auth-token', query)).result, {})
    assert.equal((await call('host/passkey-assert', {})).error.code, -32005)
    assert.equal((await call('host/unknown-method', {})).error.code, -32601)
  }
)

void test('a session change during bearer resolution cannot release the prior token', async (t) => {
  let generation = 1
  const resolve = createHostRequestHandlers({
    ...(await profile(t)),
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'account', generation }),
      getSessionToken: async () => {
        generation++
        return 'stale'
      }
    }
  })['host/auth-token']
  assert.deepEqual(await resolve({ serverId: 'lody-cloud', forceRefresh: true }), {})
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

void test('P0 & P1-5: host/auth-token binds targetOrigin, reuses safeStorage-sealed cli_api_key per user+server, and revokes on logout', async (t) => {
  const { createHostRequestHandlers, revokeDesktopDaemonCredential } =
    await import('./app-server-host-handlers.ts')
  const base = await profile(t)
  const calls = []
  let nextKeyNum = 1
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    calls.push({ url: String(url), method: init?.method, auth: init?.headers?.Authorization, body })
    if (String(url).endsWith('/api/cli/api-key/create')) {
      const n = nextKeyNum++
      return new Response(
        JSON.stringify({ apiKey: `lody_cli_key_${n}`, apiKeyId: `key-id-${n}` }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (String(url).endsWith('/api/cli/api-key/revoke')) {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('not found', { status: 404 })
  }

  let identity = { userId: 'user-a', generation: 1 }
  let sessionToken = 'sess-token-a'
  const options = {
    ...base,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: {
      getCachedSessionIdentity: () => identity,
      getSessionToken: async () => sessionToken
    }
  }
  const handlers = createHostRequestHandlers(options)
  const authToken = handlers['host/auth-token']

  // 1. Mismatched targetOrigin MUST return {} (never leak session token or mint API key)
  assert.deepEqual(
    await authToken({
      serverId: 'lody-cloud',
      targetOrigin: 'https://evil.example',
      credentialKind: 'cli_api_key'
    }),
    {}
  )
  assert.deepEqual(
    await authToken({
      serverId: 'lody-cloud',
      targetOrigin: 'https://evil.example'
    }),
    {}
  )
  // Missing targetOrigin when authSiteOrigin is configured MUST also be refused
  assert.deepEqual(
    await authToken({
      serverId: 'lody-cloud',
      credentialKind: 'cli_api_key'
    }),
    {}
  )
  assert.equal(calls.length, 0)

  // 2. Matching targetOrigin mints ONCE, seals with safeStorage, and reuses across restarts
  const first = await authToken({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(first, { token: 'lody_cli_key_1', userId: 'user-a' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://auth.lody.example/api/cli/api-key/create')

  // Second request (and a brand-new handler instance simulating app/subsystem restart) MUST reuse without minting
  const second = await authToken({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(second, { token: 'lody_cli_key_1', userId: 'user-a' })
  const reopenedHandlers = createHostRequestHandlers(options)
  const third = await reopenedHandlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(third, { token: 'lody_cli_key_1', userId: 'user-a' })
  assert.equal(calls.length, 1)

  // 3. Different user gets its own credential (no cross-account bleed)
  identity = { userId: 'user-b', generation: 2 }
  sessionToken = 'sess-token-b'
  const userB = await reopenedHandlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(userB, { token: 'lody_cli_key_2', userId: 'user-b' })
  assert.equal(calls.length, 2)

  // 4. Logout revokes user-b's key and removes sealed entry
  assert.equal(typeof revokeDesktopDaemonCredential, 'function')
  await revokeDesktopDaemonCredential(options)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].url, 'https://auth.lody.example/api/cli/api-key/revoke')
  assert.deepEqual(calls[2].body, { keyId: 'key-id-2' })

  // Next login for user-b mints a fresh key (not the revoked one)
  const userBAgain = await reopenedHandlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(userBAgain, { token: 'lody_cli_key_3', userId: 'user-b' })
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
          LODY_AUTH_URL: 'https://evil-shell.example'
        }
      },
      spawnEnvOverrides: {
        LODY_PLATFORM: 'cloud',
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

void test('Round 2 #2: when safeStorage is unavailable, three restarts within one run mint at most one key and revoke on quit', async (t) => {
  const handlersMod = await import('./app-server-host-handlers.ts')
  const {
    createHostRequestHandlers,
    createDesktopDaemonCredentialStore,
    revokeEphemeralDesktopDaemonCredentials
  } = handlersMod
  assert.equal(typeof createDesktopDaemonCredentialStore, 'function')
  assert.equal(typeof revokeEphemeralDesktopDaemonCredentials, 'function')

  const dataDir = await mkdtemp(join(tmpdir(), 'lody-no-safestorage-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const calls = []
  let nextKeyNum = 1
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    calls.push({ url: String(url), body })
    if (String(url).endsWith('/api/cli/api-key/create')) {
      const n = nextKeyNum++
      return new Response(
        JSON.stringify({ apiKey: `lody_cli_mem_${n}`, apiKeyId: `mem-key-${n}` }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (String(url).endsWith('/api/cli/api-key/revoke')) {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('not found', { status: 404 })
  }

  const credentialStore = createDesktopDaemonCredentialStore()
  const baseOptions = {
    dataDir,
    packaged: true,
    devCustody: false,
    safeStorage: {
      isEncryptionAvailable: () => false,
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: async () => {
        throw new Error('keychain unavailable')
      },
      decryptStringAsync: async () => {
        throw new Error('keychain unavailable')
      }
    },
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    credentialStore,
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'user-linux', generation: 1 }),
      getSessionToken: async () => 'sess-linux'
    }
  }

  // Simulate three subsystem restarts in one app run (recreating handlers each time)
  for (let i = 0; i < 3; i += 1) {
    const h = createHostRequestHandlers(baseOptions)['host/auth-token']
    const res = await h({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key',
      forceRefresh: i === 2
    })
    assert.deepEqual(res, { token: 'lody_cli_mem_1', userId: 'user-linux' })
  }
  assert.equal(
    calls.filter((c) => c.url.endsWith('/api/cli/api-key/create')).length,
    1,
    `expected exactly 1 mint across 3 restarts without safeStorage, got ${JSON.stringify(calls)}`
  )

  // App quit revokes the in-memory key best-effort
  await revokeEphemeralDesktopDaemonCredentials(baseOptions)
  assert.deepEqual(
    calls.filter((c) => c.url.endsWith('/api/cli/api-key/revoke')).map((c) => c.body),
    [{ keyId: 'mem-key-1' }]
  )
})

void test('offline launch reuses an existing sealed CLI key via getVerifiedSessionAccountId and mints nothing when absent', async (t) => {
  const base = await profile(t)
  const emptyDir = await mkdtemp(join(tmpdir(), 'lody-offline-empty-'))
  t.after(() => rm(emptyDir, { recursive: true, force: true }))
  const calls = []

  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' })
    if (String(url).endsWith('/api/cli/api-key/create')) {
      return new Response(
        JSON.stringify({ apiKey: 'lody_cli_sealed_offline', apiKeyId: 'kid-offline-1' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }

  // 1. Online sign-in seals user-a's CLI key on disk.
  const onlineHandler = createHostRequestHandlers({
    ...base,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'user-a', generation: 1 }),
      getVerifiedSessionAccountId: () => 'user-a',
      getBootstrapSession: async () => ({ token: 'cookie-a', userId: 'user-a' })
    }
  })['host/auth-token']

  assert.deepEqual(
    await onlineHandler({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key'
    }),
    { token: 'lody_cli_sealed_offline', userId: 'user-a' }
  )
  assert.equal(calls.length, 1)

  // 2. Offline cold launch (getBootstrapSession returns userId: null, persisted cookie confirms user-a):
  //    reuses the existing sealed key without calling the network.
  const offlineAuth = {
    getCachedSessionIdentity: () => ({ userId: null, generation: 1 }),
    getVerifiedSessionAccountId: () => 'user-a',
    getBootstrapSession: async () => ({ token: 'cookie-a', userId: null })
  }
  const offlineWithKey = createHostRequestHandlers({
    ...base,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: offlineAuth
  })['host/auth-token']

  assert.deepEqual(
    await offlineWithKey({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key'
    }),
    { token: 'lody_cli_sealed_offline', userId: 'user-a' }
  )
  assert.deepEqual(
    await offlineWithKey({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key',
      forceRefresh: true
    }),
    {}
  )

  // 3. Offline cold launch with no sealed key returns {} and mints nothing.
  const offlineNoKey = createHostRequestHandlers({
    ...base,
    dataDir: emptyDir,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: offlineAuth
  })['host/auth-token']

  assert.deepEqual(
    await offlineNoKey({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key'
    }),
    {}
  )
  assert.equal(
    calls.length,
    1,
    `offline launch must not mint or revoke, got ${JSON.stringify(calls)}`
  )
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
  currentIdentity = { userId: 'user-b', generation: 2 }
  for (const listener of identityListeners) listener()
  const deadline = Date.now() + 1_000
  while (Date.now() < deadline && !rpcMethods.includes(METHOD_DAEMON_STOP)) {
    await new Promise((r) => setTimeout(r, 15))
  }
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
          { user: sessionUser, session: { token: activeToken, userId: sessionUser.id } },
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
      { console: { ...console, warn: () => {} } }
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

void test('DesktopHost handlers: host/recovery-file-dialog and host/passkey-assert bridge native dialog and passkey port without leaking secret files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-host-recovery-'))
  try {
    const prfRaw = new Uint8Array(32).fill(0x42)
    let registerCalls = 0
    let cancelNext = false
    const handlers = createHostRequestHandlers({
      dataDir: dir,
      safeStorage: {
        isEncryptionAvailable: () => false,
        isAsyncEncryptionAvailable: async () => false,
        getSelectedStorageBackend: () => 'basic_text',
        encryptStringAsync: async () => Buffer.alloc(0),
        decryptStringAsync: async () => ({ result: '' })
      },
      packaged: false,
      devCustody: true,
      defaultPasskeyLabel: () => 'Mac · macOS 15.0',
      recoveryFileDialog: {
        showSaveDialog: async (opts) => {
          assert.equal(opts.defaultPath, 'lody-recovery.lodyrecovery')
          return { canceled: false, filePath: join(dir, 'saved.lodyrecovery') }
        },
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: [join(dir, 'saved.lodyrecovery')]
        })
      },
      passkeyPort: {
        available: async () => true,
        register: async (req) => {
          registerCalls += 1
          assert.equal(req.rpId, 'lody.ai')
          if (cancelNext) {
            cancelNext = false
            const err = new Error('cancelled')
            err.code = 'e2ee_passkey_cancelled'
            throw err
          }
          return { credentialId: Buffer.from([1, 2, 3, 4]).toString('base64url'), prfEnabled: true }
        },
        authenticate: async (req) => {
          assert.equal(req.rpId, 'lody.ai')
          return {
            credentialId: Buffer.from([1, 2, 3, 4]).toString('base64url'),
            userHandle: new Uint8Array(32).fill(0xaa),
            userVerified: true,
            prfFirst: prfRaw
          }
        }
      }
    })

    const saveRes = await handlers['host/recovery-file-dialog']({
      mode: 'save',
      defaultPath: 'lody-recovery.lodyrecovery'
    })
    assert.deepEqual(saveRes, { canceled: false, filePath: join(dir, 'saved.lodyrecovery') })

    const openRes = await handlers['host/recovery-file-dialog']({ mode: 'open' })
    assert.deepEqual(openRes, { canceled: false, filePath: join(dir, 'saved.lodyrecovery') })

    const availRes = await handlers['host/passkey-assert']({ mode: 'available' })
    assert.equal(availRes.available, true)
    assert.equal(availRes.defaultLabel, 'Mac · macOS 15.0')

    const regRes = await handlers['host/passkey-assert']({
      mode: 'register',
      rpId: 'lody.ai',
      userHandleB64: Buffer.alloc(32, 0xaa).toString('base64'),
      userName: 'Lody recovery vault'
    })
    assert.equal(registerCalls, 1)
    assert.equal(regRes.prfEnabled, true)
    assert.equal(regRes.credentialIdB64, Buffer.from([1, 2, 3, 4]).toString('base64'))

    cancelNext = true
    const cancelRes = await handlers['host/passkey-assert']({
      mode: 'register',
      rpId: 'lody.ai',
      userHandleB64: Buffer.alloc(32, 0xaa).toString('base64')
    })
    assert.equal(cancelRes.cancelled, true)

    const authRes = await handlers['host/passkey-assert']({
      mode: 'authenticate',
      rpId: 'lody.ai',
      allowCredentialIdsB64: [Buffer.from([1, 2, 3, 4]).toString('base64')]
    })
    assert.equal(authRes.userVerified, true)
    assert.equal(authRes.prfEnabled, true)
    assert.equal(authRes.prfOutputB64, Buffer.alloc(32, 0x42).toString('base64'))
    assert.ok(
      prfRaw.every((b) => b === 0),
      'host handler must wipe prfFirst buffer after base64 encoding'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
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

void test('PR1: DesktopHost disconnect reconnects live server, restores agent, and preserves E2EE cutover fence', async () => {
  const { runtime } = await loadRuntimeModules()
  let hostDisconnected = null
  let hostConnected = true
  let connectCalls = 0
  let setEnabledCalls = 0
  let spawnCalls = 0
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    recoveryBackoffMs: [5, 5, 5],
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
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
    }),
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
    },
    createBridgeManager: () => ({
      isReady: true,
      start: async () => {},
      reconfigure: async () => {},
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => 1,
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {}
  })

  try {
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

    await new Promise((r) => setTimeout(r, 40))
    assert.equal(spawnCalls, 0)
    assert.equal(connectCalls, 2)
    assert.equal(setEnabledCalls, 2)
    assert.equal(rt.isE2eeCutoverActive(), true)
    assert.equal(
      rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
      'running'
    )
  } finally {
    await rt.shutdown('test_done')
  }
  assert.equal(rt.isE2eeCutoverActive(), false)
})

void test('PR1: spawned server crash respawns, reconfigures bridge with fresh uiToken, reissues ports, and trips breaker after 3 crashes', async () => {
  const exitHandlers = []
  let spawnCount = 0
  let hostCount = 0
  let reconfigureCalls = 0
  let reissueCalls = 0
  let mintedTokens = []
  let resolvedConfigs = []
  let agentEnableCalls = 0
  const recoveryEvents = []
  let capturedResolveConfig = null
  let capturedOnBridgeRestarted = null

  const { runtime } = await loadRuntimeModules({
    startProcessLegacy: () => {
      spawnCount += 1
      const pid = 8000 + spawnCount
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
    }
  })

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

  let alivePid = 8001
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    recoveryBackoffMs: [5, 5, 5],
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    isPidAlive: (pid) => pid === alivePid,
    probeEndpoint: async () => ({ status: 'listening' }),
    discoverEndpoint: () => {
      if (spawnCount === 0) return { status: 'absent', dataDir: '/tmp/lody-respawn' }
      return { status: 'absent', dataDir: '/tmp/lody-respawn' }
    },
    waitForServerReady: async (_timeout, expectedPid) => {
      alivePid = expectedPid
      return makeDiscovery(expectedPid)
    },
    createHostControl: () => {
      hostCount += 1
      const id = hostCount
      return {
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
      }
    },
    createBridgeManager: (opts) => {
      capturedResolveConfig = opts.resolveConfig
      capturedOnBridgeRestarted = opts.onBridgeRestarted
      return {
        isReady: true,
        start: async () => {
          resolvedConfigs.push(await opts.resolveConfig())
        },
        reconfigure: async () => {
          reconfigureCalls += 1
          resolvedConfigs.push(await capturedResolveConfig())
          capturedOnBridgeRestarted?.()
        },
        updateAccessFence: () => {},
        reissueActiveWindowPorts: async () => {
          reissueCalls += 1
          return 2
        },
        shutdown: async () => {}
      }
    },
    registerPortBroker: () => () => {},
    onRecoveryRequired: (ev) => recoveryEvents.push(ev)
  })

  try {
    assert.equal(await rt.start(), true)
    await rt.initializeWorkspaceAndAgent(() => true)
    assert.equal(spawnCount, 1)
    assert.equal(agentEnableCalls, 1)
    assert.equal(mintedTokens[0], 'fresh-ui-token-1')

    // Crash 1 -> respawn 2, fresh uiToken, bridge reconfigure, port reissue, agent restored.
    alivePid = -1
    exitHandlers[0](137, 'SIGKILL')
    assert.equal(rt.isE2eeCutoverActive(), true)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(spawnCount, 2)
    assert.equal(reconfigureCalls, 1)
    assert.equal(reissueCalls, 1)
    assert.equal(agentEnableCalls, 2)
    assert.equal(resolvedConfigs[1].endpoint, '/tmp/lody-respawn-8002.sock')
    assert.equal(resolvedConfigs[1].uiToken, 'fresh-ui-token-2')
    assert.equal(recoveryEvents.length, 0)

    // Crash 2 -> respawn 3.
    alivePid = -1
    exitHandlers[1](137, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(spawnCount, 3)
    assert.equal(recoveryEvents.length, 0)

    // Crash 3 -> circuit breaker opens, stops auto-retrying, emits onRecoveryRequired, keeps E2EE fence.
    alivePid = -1
    exitHandlers[2](137, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(spawnCount, 3)
    assert.equal(recoveryEvents.length, 1)
    assert.equal(recoveryEvents[0].crashCount, 3)
    assert.equal(recoveryEvents[0].fatal, false)
    assert.equal(rt.getStatus().recovery?.crashCount, 3)
    assert.equal(rt.isE2eeCutoverActive(), true)

    // Explicit retryBridgeRecovery resets breaker and performs full respawn/reconnect.
    const retryRes = await rt.retryBridgeRecovery()
    assert.equal(retryRes.ok, true)
    assert.equal(spawnCount, 4)
    assert.equal(reconfigureCalls, 3)
    assert.equal(reissueCalls, 3)
    assert.equal(rt.getStatus().recovery, null)
    assert.equal(resolvedConfigs.at(-1).endpoint, '/tmp/lody-respawn-8004.sock')
    assert.equal(resolvedConfigs.at(-1).uiToken, 'fresh-ui-token-4')
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('PR1: preempted DesktopHost never auto-respawns and keeps E2EE fence active until shutdown', async () => {
  const { runtime } = await loadRuntimeModules()
  let hostOnPreempted = null
  let hostOnDisconnected = null
  let spawnCalls = 0
  let hostPreempted = false
  let serverAlive = true

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    recoveryBackoffMs: [5, 5, 5],
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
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
      serverAlive ? { status: 'listening' } : { status: 'not_listening', code: 'ECONNREFUSED' },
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
    hostPreempted = true
    serverAlive = false
    hostOnPreempted({ oldEpoch: 1, newEpoch: 2, reason: 'replaced_by_new_host' })
    hostOnDisconnected('host_control_disconnected')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(spawnCalls, 0)
    assert.equal(rt.isE2eeCutoverActive(), true)
    const retryRes = await rt.retryBridgeRecovery()
    assert.equal(retryRes.ok, false)
    assert.equal(retryRes.error, 'host_preempted')
    assert.equal(spawnCalls, 0)
  } finally {
    await rt.shutdown('test_done')
  }
  assert.equal(rt.isE2eeCutoverActive(), false)
})

void test('PR1 P1-1: crash of respawned server during agent restore triggers follow-up retry and breaker', async () => {
  const exitHandlers = []
  let spawnCount = 0
  let hostCount = 0
  let alivePid = -1
  let crashDuringRestore = true
  const recoveryEvents = []

  const { runtime } = await loadRuntimeModules({
    startProcessLegacy: () => {
      spawnCount += 1
      const pid = 9000 + spawnCount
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
    }
  })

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

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    recoveryBackoffMs: [5, 5, 5],
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    isPidAlive: (pid) => pid === alivePid,
    probeEndpoint: async () => ({ status: 'listening' }),
    discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-p1-1' }),
    waitForServerReady: async (_timeout, expectedPid) => {
      alivePid = expectedPid
      return makeDiscovery(expectedPid)
    },
    createHostControl: () => {
      hostCount += 1
      const id = hostCount
      return {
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
              exitHandlers[1](137, 'SIGKILL')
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
      }
    },
    createBridgeManager: (opts) => ({
      isReady: true,
      start: async () => {},
      reconfigure: async () => {
        opts.onBridgeRestarted?.()
      },
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => 1,
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {},
    onRecoveryRequired: (ev) => recoveryEvents.push(ev)
  })

  try {
    assert.equal(await rt.start(), true)
    await rt.initializeWorkspaceAndAgent(() => true)
    assert.equal(spawnCount, 1)

    // Crash #1 spawns #2, which dies mid-restore; P1-1 must schedule crash #2 and respawn #3.
    alivePid = -1
    exitHandlers[0](137, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(spawnCount, 3, 'mid-recovery crash must trigger follow-up respawn #3')
    assert.equal(recoveryEvents.length, 0)
    assert.equal(
      rt.getAgentSubsystemCliState({ localAgentEnabled: true, preventSleepEnabled: true }).phase,
      'running'
    )

    // Crash #3 opens the circuit breaker and surfaces recovery banner.
    alivePid = -1
    exitHandlers[2](137, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(spawnCount, 3)
    assert.equal(recoveryEvents.length, 1)
    assert.equal(recoveryEvents[0].crashCount, 3)
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('PR1 P1-2: failed bridge reconfigure after respawn still completes on next retry even when server is reachable', async () => {
  const exitHandlers = []
  let spawnCount = 0
  let hostCount = 0
  let alivePid = -1
  let failNextMint = true
  let bridgeReady = true
  let reconfigureCalls = 0
  let reissueCalls = 0
  const resolvedConfigs = []
  let capturedResolveConfig = null
  let capturedOnBridgeRestarted = null

  const { runtime } = await loadRuntimeModules({
    startProcessLegacy: () => {
      spawnCount += 1
      const pid = 9500 + spawnCount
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
    }
  })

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

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    recoveryBackoffMs: [10, 10, 10],
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    isPidAlive: (pid) => pid === alivePid,
    probeEndpoint: async () =>
      alivePid > 0 ? { status: 'listening' } : { status: 'not_listening', code: 'ECONNREFUSED' },
    discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-p1-2' }),
    waitForServerReady: async (_timeout, expectedPid) => {
      alivePid = expectedPid
      return makeDiscovery(expectedPid)
    },
    createHostControl: () => {
      hostCount += 1
      const id = hostCount
      return {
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
      }
    },
    createBridgeManager: (opts) => {
      capturedResolveConfig = opts.resolveConfig
      capturedOnBridgeRestarted = opts.onBridgeRestarted
      return {
        get isReady() {
          return bridgeReady
        },
        start: async () => {
          resolvedConfigs.push(await opts.resolveConfig())
        },
        reconfigure: async () => {
          reconfigureCalls += 1
          bridgeReady = false
          const cfg = await capturedResolveConfig()
          resolvedConfigs.push(cfg)
          bridgeReady = true
          capturedOnBridgeRestarted?.()
        },
        updateAccessFence: () => {},
        reissueActiveWindowPorts: async () => {
          reissueCalls += 1
          return 1
        },
        shutdown: async () => {}
      }
    },
    registerPortBroker: () => () => {}
  })

  try {
    assert.equal(await rt.start(), true)
    await rt.initializeWorkspaceAndAgent(() => true)
    assert.equal(spawnCount, 1)

    // Crash server #1 -> spawns server #2 -> mintUiToken fails on reconfigure attempt #1
    // -> retry #2 probes server #2 as reachable and MUST still complete reconfigure + port reissue.
    alivePid = -1
    exitHandlers[0](137, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(spawnCount, 2, 'must reuse reachable server #2 instead of respawning again')
    assert.equal(
      reconfigureCalls,
      2,
      'must retry incomplete reconfigure even on host-ready fast path'
    )
    assert.equal(reissueCalls, 1)
    assert.equal(bridgeReady, true)
    assert.equal(resolvedConfigs.at(-1).endpoint, '/tmp/lody-p1-2-9502.sock')
    assert.equal(resolvedConfigs.at(-1).uiToken, 'fresh-tok-2')
  } finally {
    await rt.shutdown('test_done')
  }
})

void test('PR1 round-2 P1-1: transient daemon/start BUSY failure with auto-start off retries until success and gates retryBridgeRecovery', async () => {
  const exitHandlers = []
  let spawnCount = 0
  let hostCount = 0
  let alivePid = -1
  let startDaemonCalls = 0
  let failStartDaemonRemaining = 1
  const recoveryEvents = []

  const { runtime } = await loadRuntimeModules({
    startProcessLegacy: () => {
      spawnCount += 1
      const pid = 9700 + spawnCount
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
    }
  })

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

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({ enabled: true, source: 'environment' }),
    recoveryBackoffMs: [10, 10, 10],
    getLocalAgentAutoStartEnabled: () => false,
    resolveAppServerBinary: () => '/usr/local/bin/lody-app-server',
    queryBinaryVersion: async () => '0.121.0',
    isPidAlive: (pid) => pid === alivePid,
    probeEndpoint: async () =>
      alivePid > 0 ? { status: 'listening' } : { status: 'not_listening', code: 'ECONNREFUSED' },
    discoverEndpoint: () => ({ status: 'absent', dataDir: '/tmp/lody-ws-restore' }),
    waitForServerReady: async (_timeout, expectedPid) => {
      alivePid = expectedPid
      return makeDiscovery(expectedPid)
    },
    createHostControl: () => {
      hostCount += 1
      const id = hostCount
      return {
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
      }
    },
    createBridgeManager: (opts) => ({
      isReady: true,
      start: async () => {},
      reconfigure: async () => {
        opts.onBridgeRestarted?.()
      },
      updateAccessFence: () => {},
      reissueActiveWindowPorts: async () => 1,
      shutdown: async () => {}
    }),
    registerPortBroker: () => () => {},
    onRecoveryRequired: (ev) => recoveryEvents.push(ev)
  })

  try {
    assert.equal(await rt.start(), true)
    await rt.initializeWorkspaceAndAgent(() => false)
    assert.equal(spawnCount, 1)
    assert.equal(startDaemonCalls, 1)

    // Crash server #1 -> respawn #2 -> first daemon/start returns BUSY -> automatic retry succeeds.
    failStartDaemonRemaining = 1
    alivePid = -1
    exitHandlers[0](137, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(spawnCount, 2, 'must reuse reachable server #2 when retrying daemon/start')
    assert.equal(startDaemonCalls, 3, 'initial (1) + BUSY retry (2) + succeeded retry (3)')
    assert.equal(recoveryEvents.length, 0)

    // If daemon/start keeps failing, retryBridgeRecovery must NOT return { ok: true } prematurely.
    failStartDaemonRemaining = 5
    alivePid = -1
    exitHandlers[1](137, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 90))
    assert.equal(recoveryEvents.length, 1, 'persistent daemon/start failure must trip breaker')
    assert.equal((await rt.retryBridgeRecovery()).ok, false)

    failStartDaemonRemaining = 0
    assert.equal((await rt.retryBridgeRecovery()).ok, true)
    assert.equal(rt.getStatus().recovery, null)
  } finally {
    await rt.shutdown('test_done')
  }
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
