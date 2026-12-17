import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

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

async function loadRuntimeModules() {
  const [discoverySource, runtimeSource, bridgeSource, mgrSource, hostSource] = await Promise.all([
    readFile(new URL('./app-server-discovery.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-runtime.ts', import.meta.url), 'utf8'),
    readFile(new URL('../app-server-bridge.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-bridge-manager.ts', import.meta.url), 'utf8'),
    readFile(new URL('./app-server-host-control.ts', import.meta.url), 'utf8')
  ])
  const [wire, sharedDiscovery, sharedPipe] = await Promise.all([
    import('../../shared/app-server-wire.ts'),
    import('@lody/shared/node/app-server-discovery'),
    import('@lody/shared/node/app-server-pipe')
  ])
  const electronMock = {
    app: new EventEmitter(),
    ipcMain: new EventEmitter(),
    MessageChannelMain: class {},
    utilityProcess: { fork() {} }
  }
  const bridgeExports = transpileIntoRealm(bridgeSource, {
    '@lody/shared/node/process': { nodeProcessLive: { kill() {} } },
    '../shared/app-server-wire': wire
  })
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
      '../../shared/app-server-wire': wire
    }
  )
  const hostExports = transpileIntoRealm(hostSource, {
    '@lody/shared/node/app-server-discovery': sharedDiscovery,
    '@lody/shared/node/app-server-pipe': sharedPipe,
    '../../shared/app-server-wire': wire
  })
  const discoveryExports = transpileIntoRealm(discoverySource, {
    '@lody/shared/app-server-wire': wire,
    '@lody/shared/node/app-server-discovery': sharedDiscovery,
    '../platform': { mainPlatformKind: 'cloud' }
  })
  const runtimeExports = transpileIntoRealm(runtimeSource, {
    '@lody/shared/node/process': {
      nodeProcessLive: { kill() {}, spawnSync: () => ({ status: 1 }) },
      startProcessLegacy: () => {
        throw new Error('unexpected spawn')
      }
    },
    '../../shared/app-server-wire': wire,
    '../app-server-cutover-switch': {
      initAppServerCutoverSwitch: () => ({
        enabled: false,
        source: 'default',
        modules: {
          workspaceMeta: false,
          roostSessions: false,
          todayBridge: false,
          e2eeRuntime: false
        }
      })
    },
    '../platform': {
      desktopInstallationProfile: { releaseChannel: 'nightly' },
      isLocalPlatform: () => false,
      readLocalPlatformSnapshot: async () => null
    },
    '../window-state': { productWindows: new Set() },
    './app-server-bridge-manager': mgrExports,
    './app-server-discovery': discoveryExports,
    './app-server-host-control': hostExports,
    './native-encrypted-workspaces': {
      onNativeBridgeEpochEvent: () => () => {}
    }
  })

  return { discovery: discoveryExports, runtime: runtimeExports, mgr: mgrExports }
}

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
      source: 'default',
      modules: {
        workspaceMeta: false,
        roostSessions: false,
        todayBridge: false,
        e2eeRuntime: false
      }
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
  let capturedResolveConfig = null
  let capturedResolveScope = null

  let authIdentity = { userId: 'user-1', generation: 1 }
  const authListeners = new Set()
  const nativeEpochListeners = new Set()

  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'setting',
      modules: {
        workspaceMeta: true,
        roostSessions: true,
        todayBridge: true,
        e2eeRuntime: true
      }
    }),
    discoverEndpoint: () => ({
      status: 'ready',
      source: 'metadata',
      dataDir: '/tmp/lody-data',
      endpoint: 'unix:///tmp/lody-app.sock',
      ipcPath: '/tmp/lody-app.sock',
      hostSecret: 'secret-host-1'
    }),
    authService: {
      getCachedSessionIdentity: () => authIdentity,
      subscribeCachedSessionIdentity: (fn) => {
        authListeners.add(fn)
        return () => authListeners.delete(fn)
      }
    },
    isLocalPlatform: () => false,
    createHostControl: (opts) => {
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

  authIdentity = { userId: 'user-2', generation: 3 }
  for (const fn of authListeners) fn()
  assert.deepEqual(fenceUpdates.at(-1), {
    accountEpoch: 3,
    workspaceEpoch: 1,
    reason: 'account_switched'
  })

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

void test('R4 coalesces concurrent start() calls and preserves Stable zero-exposure when cutover is disabled', async () => {
  const {
    runtime: { AppServerRuntime }
  } = await loadRuntimeModules()
  let discoverCount = 0
  let hostCreateCount = 0

  const rt = new AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'env_override',
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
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
          await new Promise((resolve) => setTimeout(resolve, 15))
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

  const [r1, r2] = await Promise.all([rt.start(), rt.start()])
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
      source: 'default',
      modules: {
        workspaceMeta: false,
        roostSessions: false,
        todayBridge: false,
        e2eeRuntime: false
      }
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
      source: 'env_override',
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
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
      source: 'env_override',
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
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

void test('a competing profile owner cannot receive the spawned host secret', async () => {
  const { runtime } = await loadRuntimeModules()
  let stopped = false
  let exposed = false
  const rt = new runtime.AppServerRuntime({
    getCutoverSwitch: () => ({
      enabled: true,
      source: 'environment',
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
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
