import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'
import {
  APP_SERVER_BRIDGE_ACQUIRE_CHANNEL,
  APP_SERVER_BRIDGE_PORT_CHANNEL,
  APP_SERVER_BRIDGE_REISSUE_CHANNEL
} from '@lody/shared/app-server-wire'

const require = createRequire(import.meta.url)

async function loadBridgeManagerModule() {
  const source = await readFile(new URL('./app-server-bridge-manager.ts', import.meta.url), 'utf8')
  const exports = {}
  const electronMock = {
    app: new EventEmitter(),
    ipcMain: new EventEmitter(),
    MessageChannelMain: class {},
    utilityProcess: { fork() {} }
  }
  const deps = {
    electron: electronMock,
    '@lody/shared/node/process': { nodeProcessLive: { kill() {} } },
    '../desktop-log': {
      getDesktopLog: () => ({ debug() {}, info() {}, warn() {}, error() {}, flushSync() {} })
    },
    '../desktop-log-core': {
      redactDesktopLogText: (s) => s
    },
    '../ipc/product-renderer-url': await import('../ipc/product-renderer-url.ts'),
    '../window-state': { productWindows: new Set() },
    '@lody/shared/app-server-wire': await import('@lody/shared/app-server-wire')
  }
  runInNewContext(
    ts.transpileModule(
      source.replaceAll('import.meta.url', "'file:///app/out/main/application.js'"),
      {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
      }
    ).outputText,
    {
      exports,
      __dirname: '/app/out/main/services',
      process,
      Buffer,
      URL,
      setTimeout: (...args) => globalThis.setTimeout(...args),
      clearTimeout: (id) => globalThis.clearTimeout(id),
      setInterval: (...args) => globalThis.setInterval(...args),
      clearInterval: (id) => globalThis.clearInterval(id),
      require: (id) => (Object.hasOwn(deps, id) ? deps[id] : require(id))
    }
  )
  return { ...exports, electronMock }
}

class FakeUtilityChild extends EventEmitter {
  constructor(pid) {
    super()
    this.pid = pid
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    this.posted = []
    this.terminated = false
  }

  postMessage(message, transfer) {
    this.posted.push({ message, transfer })
  }

  terminate() {
    this.terminated = true
    return true
  }
}

function makeSender(id, options = {}) {
  const emitter = new EventEmitter()
  let destroyed = Boolean(options.destroyed)
  const sentMessages = []
  const mainFrame = options.mainFrame ?? {
    parent: null,
    url: options.url ?? 'http://127.0.0.1:5173/'
  }
  return {
    id,
    mainFrame,
    isDestroyed: () => destroyed,
    destroyNow: () => {
      destroyed = true
      emitter.emit('destroyed')
    },
    postMessage: (channel, message, transfer) => {
      sentMessages.push({ channel, message, transfer })
    },
    on: (ev, fn) => emitter.on(ev, fn),
    removeListener: (ev, fn) => emitter.removeListener(ev, fn),
    listenerCount: (ev) => emitter.listenerCount(ev),
    emit: (ev, ...args) => emitter.emit(ev, ...args),
    sentMessages
  }
}

function makeFakePortPair() {
  const closed = { port1: false, port2: false }
  return {
    port1: {
      close: () => {
        closed.port1 = true
      }
    },
    port2: {
      close: () => {
        closed.port2 = true
      }
    },
    closed
  }
}

void test('createSanitizedBridgeEnv strips dangerous variables case-insensitively, coerces all values to string, and excludes secrets', async () => {
  const { createSanitizedBridgeEnv } = await loadBridgeManagerModule()
  const env = createSanitizedBridgeEnv({
    baseEnv: {
      PATH: '/usr/bin',
      DEBUG: '*',
      debug: 'app:*',
      NODE_OPTIONS: '--inspect',
      node_options: '--max-old-space-size=4096',
      LD_PRELOAD: '/tmp/evil.so',
      ld_preload: '/tmp/evil2.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      dyld_insert_libraries: '/tmp/evil2.dylib',
      UNDEFINED_VAR: undefined
    },
    parentPid: 12345,
    serviceName: 'lody-app-server-bridge-1',
    dataDir: '/tmp/lody-data',
    extra: {
      NUMERIC_FLAG: 42,
      BOOL_FLAG: true,
      Debug: 'sneaky',
      MISSING: undefined
    }
  })

  for (const key of Object.keys(env)) {
    assert.equal(typeof env[key], 'string')
    assert.equal(
      ['DEBUG', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES'].includes(key.toUpperCase()),
      false
    )
  }
  assert.equal(env.LODY_BRIDGE_PARENT_PID, '12345')
  assert.equal(env.LODY_BRIDGE_SERVICE_NAME, 'lody-app-server-bridge-1')
  assert.equal(env.LODY_BRIDGE_DATA_DIR, '/tmp/lody-data')
  assert.equal(env.NUMERIC_FLAG, '42')
  assert.equal(env.BOOL_FLAG, 'true')
  assert.equal('UNDEFINED_VAR' in env, false)
  assert.equal('MISSING' in env, false)
})

const plain = (value) => JSON.parse(JSON.stringify(value))

void test('validateBridgeSenderFrame blocks null frames, subframes/iframes, spoofing substrings, and allows exact main frame origin', async () => {
  const { validateBridgeSenderFrame } = await loadBridgeManagerModule()
  const allowOrigins = new Set(['http://127.0.0.1:5173', 'https://app.lody.ai'])
  const sender = makeSender(1, { url: 'http://127.0.0.1:5173/' })

  assert.deepEqual(
    plain(
      validateBridgeSenderFrame({ sender, senderFrame: null }, { allowedOrigins: allowOrigins })
    ),
    {
      ok: false,
      reason: 'missing_sender_frame'
    }
  )
  assert.deepEqual(
    plain(
      validateBridgeSenderFrame(
        { sender, senderFrame: { parent: {}, url: 'http://127.0.0.1:5173/' } },
        { allowedOrigins: allowOrigins }
      )
    ),
    { ok: false, reason: 'subframe_forbidden' }
  )
  assert.deepEqual(
    plain(
      validateBridgeSenderFrame(
        { sender, senderFrame: { parent: null, url: 'http://127.0.0.1:5173/' } },
        { allowedOrigins: allowOrigins }
      )
    ),
    { ok: false, reason: 'non_main_frame_forbidden' }
  )

  const evilSender = makeSender(2, { url: 'https://app.lody.ai.evil.com/' })
  assert.deepEqual(
    plain(
      validateBridgeSenderFrame(
        { sender: evilSender, senderFrame: evilSender.mainFrame },
        { allowedOrigins: allowOrigins }
      )
    ),
    { ok: false, reason: 'origin_not_allowlisted' }
  )

  const portMismatchSender = makeSender(4, { url: 'http://127.0.0.1:51730/' })
  assert.deepEqual(
    plain(
      validateBridgeSenderFrame(
        { sender: portMismatchSender, senderFrame: portMismatchSender.mainFrame },
        { allowedOrigins: allowOrigins }
      )
    ),
    { ok: false, reason: 'origin_not_allowlisted' }
  )

  assert.deepEqual(
    plain(
      validateBridgeSenderFrame(
        { sender, senderFrame: sender.mainFrame },
        { allowedOrigins: allowOrigins }
      )
    ),
    { ok: true, origin: 'http://127.0.0.1:5173' }
  )

  const prodSender = makeSender(3, { url: 'file:///app/out/renderer/index.html' })
  assert.equal(
    validateBridgeSenderFrame(
      { sender: prodSender, senderFrame: prodSender.mainFrame },
      { mainDirectory: '/app/out/main', platform: 'linux' }
    ).ok,
    true
  )
})

void test('two-stage readiness barrier, destroyed-window port1.close() race guard, and webContents teardown', async () => {
  const { AppServerBridgeManager } = await loadBridgeManagerModule()
  const spawned = []
  const portPairs = []
  const goneEmitter = new EventEmitter()
  const logs = []

  const manager = new AppServerBridgeManager({
    shutdownGraceMs: 50,
    zombieProbeDelayMs: 0,
    resolveConfig: () => ({
      endpoint: '/tmp/lody-test.sock',
      uiToken: 'super-secret-ui-token',
      accountEpoch: 2,
      workspaceEpoch: 4
    }),
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    forkUtilityProcess: (spec) => {
      assert.equal(spec.modulePath, '/app/out/main/app-server-bridge.js')
      assert.equal(spec.allowLoadingUnsignedLibraries, false)
      assert.equal(spec.env.LODY_BRIDGE_SERVICE_NAME, spec.serviceName)
      assert.equal(JSON.stringify(spec.env).includes('super-secret-ui-token'), false)
      const child = new FakeUtilityChild(4001)
      spawned.push({ spec, child })
      return child
    },
    createMessageChannel: () => {
      const pair = makeFakePortPair()
      portPairs.push(pair)
      return pair
    },
    subscribeChildProcessGone: (listener) => {
      goneEmitter.on('gone', listener)
      return () => goneEmitter.off('gone', listener)
    },
    getLog: () => ({
      debug: (s, m) => logs.push({ level: 'debug', s, m }),
      info: (s, m) => logs.push({ level: 'info', s, m }),
      warn: (s, m) => logs.push({ level: 'warn', s, m }),
      error: (s, m) => logs.push({ level: 'error', s, m }),
      flushSync() {}
    })
  })

  const liveSender = makeSender(10)
  const doomedSender = makeSender(11)

  const liveAcquire = manager.acquireWindowPort(
    { sender: liveSender, senderFrame: liveSender.mainFrame },
    'nonce-live',
    { accountId: 'acc', workspaceIds: ['ws-1'], accountEpoch: 2, workspaceEpoch: 4 }
  )
  const doomedAcquire = manager.acquireWindowPort(
    { sender: doomedSender, senderFrame: doomedSender.mainFrame },
    'nonce-doomed',
    { accountId: 'acc', workspaceIds: ['ws-1'], accountEpoch: 2, workspaceEpoch: 4 }
  )

  assert.equal(spawned.length, 1)
  const child = spawned[0].child
  assert.equal(child.posted.length, 0)

  const utf8Chunk = Buffer.from('hello 中文', 'utf8')
  child.stdout.write(utf8Chunk.subarray(0, 7))
  child.stdout.write(Buffer.concat([utf8Chunk.subarray(7), Buffer.from('\n')]))
  await new Promise((r) => setImmediate(r))
  assert.equal(
    logs.some((entry) => entry.level === 'info' && entry.m.includes('hello 中文')),
    true
  )

  child.emit('message', { type: 'bridge:ipc-ready' })
  await new Promise((r) => setImmediate(r))
  assert.equal(child.posted.length, 1)
  assert.equal(child.posted[0].message.type, 'bridge:configure')
  assert.equal(child.posted[0].message.uiToken, 'super-secret-ui-token')

  doomedSender.destroyNow()

  child.emit('message', {
    type: 'bridge:ready',
    connectionEpoch: 99,
    assignedConnectionId: 'conn-99'
  })

  const [liveRes, doomedRes] = await Promise.all([liveAcquire, doomedAcquire])
  assert.deepEqual(plain(liveRes), { ok: true, windowId: 10 })
  assert.deepEqual(plain(doomedRes), { ok: false, reason: 'sender_destroyed' })
  assert.equal(liveSender.sentMessages.length, 1)
  assert.equal(doomedSender.sentMessages.length, 0)

  const raceSender = makeSender(12)
  const origPost = child.postMessage.bind(child)
  child.postMessage = (message, transfer) => {
    origPost(message, transfer)
    if (message.type === 'attach-window' && message.windowId === 12) {
      raceSender.destroyNow()
    }
  }
  const raceRes = await manager.acquireWindowPort(
    { sender: raceSender, senderFrame: raceSender.mainFrame },
    'nonce-race',
    { accountId: 'acc', workspaceIds: ['ws-1'], accountEpoch: 2, workspaceEpoch: 4 }
  )
  assert.deepEqual(plain(raceRes), { ok: false, reason: 'sender_destroyed' })
  assert.equal(portPairs[1].closed.port1, true)
  assert.equal(
    child.posted.some((p) => p.message.type === 'detach-window' && p.message.windowId === 12),
    true
  )

  const detachAfterNav = child.posted.filter(
    (p) => p.message.type === 'detach-window' && p.message.windowId === 10
  )
  assert.equal(detachAfterNav.length, 0)
  liveSender.emit('did-navigate')
  const detachMsgs = child.posted.filter(
    (p) => p.message.type === 'detach-window' && p.message.windowId === 10
  )
  assert.equal(detachMsgs.length, 1)

  await manager.shutdown()
  assert.equal(child.terminated, true)
})

void test('5-minute 3-crash sliding-window circuit breaker, dual crash correlation, shutdown 6000ms kill & 1000ms zombie probe', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const { AppServerBridgeManager, BridgeCrashTracker } = await loadBridgeManagerModule()

  let clock = 1_000_000
  const tracker = new BridgeCrashTracker({ now: () => clock })
  assert.deepEqual(plain(tracker.recordCrash('crashed')), {
    action: 'restart',
    delayMs: 250,
    crashCount: 1
  })
  clock += 1000
  assert.deepEqual(plain(tracker.recordCrash('oom')), {
    action: 'restart',
    delayMs: 1000,
    crashCount: 2
  })
  clock += 5 * 60 * 1000 + 1
  assert.deepEqual(plain(tracker.recordCrash('crashed')), {
    action: 'restart',
    delayMs: 250,
    crashCount: 1
  })
  assert.deepEqual(plain(tracker.recordCrash('crashed')), {
    action: 'restart',
    delayMs: 1000,
    crashCount: 2
  })
  const tripped = plain(tracker.recordCrash('crashed'))
  assert.deepEqual(tripped, {
    action: 'cooldown',
    delayMs: 30_000,
    reason: 'crashed',
    crashCount: 3
  })
  assert.equal(tracker.isTripped, true)

  const enospcTracker = new BridgeCrashTracker({ now: () => 0 })
  assert.deepEqual(plain(enospcTracker.recordCrash('ENOSPC')), {
    action: 'cooldown',
    delayMs: 30_000,
    reason: 'ENOSPC',
    crashCount: 1
  })
  const emfileTracker = new BridgeCrashTracker({ now: () => 0 })
  assert.deepEqual(plain(emfileTracker.recordCrash('EMFILE')), {
    action: 'cooldown',
    delayMs: 30_000,
    reason: 'EMFILE',
    crashCount: 1
  })
  const fatalTracker = new BridgeCrashTracker({ now: () => 0 })
  assert.deepEqual(plain(fatalTracker.recordCrash('protocol_mismatch')), {
    action: 'stop',
    reason: 'protocol_mismatch',
    fatal: true,
    crashCount: 1
  })

  const children = []
  const goneEmitter = new EventEmitter()
  const recoveryEvents = []
  const probedPids = []
  const killedPids = []
  let wedgedPid = null

  const manager = new AppServerBridgeManager({
    resolveConfig: () => ({
      endpoint: '/tmp/lody-crash.sock',
      uiToken: 'tok',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => {
      const child = new FakeUtilityChild(5000 + children.length)
      children.push(child)
      return child
    },
    subscribeChildProcessGone: (listener) => {
      goneEmitter.on('gone', listener)
      return () => goneEmitter.off('gone', listener)
    },
    probePid: (pid) => {
      probedPids.push(pid)
      if (pid !== wedgedPid) {
        const err = new Error('ESRCH')
        err.code = 'ESRCH'
        throw err
      }
    },
    killPid: (pid, signal) => {
      killedPids.push({ pid, signal })
      wedgedPid = null
    },
    now: () => clock,
    onRecoveryRequired: (ev) => recoveryEvents.push(ev)
  })

  const startPromise = manager.start()
  assert.equal(children.length, 1)
  children[0].emit('message', { type: 'bridge:ipc-ready' })
  await Promise.resolve()
  children[0].emit('message', {
    type: 'bridge:ready',
    connectionEpoch: 1,
    assignedConnectionId: 'c1'
  })
  await startPromise

  goneEmitter.emit('gone', {
    type: 'Utility',
    reason: 'oom',
    exitCode: 137,
    serviceName: 'lody-app-server-bridge-1'
  })
  children[0].emit('exit', 137)
  assert.equal(children.length, 1)
  t.mock.timers.tick(250)
  assert.equal(children.length, 2)

  wedgedPid = children[1].pid
  children[1].emit('exit', 1)
  t.mock.timers.tick(1000)
  assert.equal(probedPids.includes(5001), true)
  assert.deepEqual(killedPids, [{ pid: 5001, signal: 'SIGKILL' }])
  assert.equal(children.length, 3)

  children[2].emit('exit', 1)
  assert.equal(recoveryEvents.length, 1)
  assert.equal(recoveryEvents[0].reason, 'abnormal-exit')
  assert.equal(recoveryEvents[0].crashCount, 3)
  assert.equal(manager.isCircuitBreakerTripped, true)
  t.mock.timers.tick(5000)
  assert.equal(children.length, 3)

  const children2 = []
  const manager2 = new AppServerBridgeManager({
    resolveConfig: () => ({
      endpoint: '/tmp/lody-shutdown.sock',
      uiToken: 'tok',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => {
      const child = new FakeUtilityChild(7000)
      children2.push(child)
      return child
    },
    subscribeChildProcessGone: () => () => {}
  })
  const p2 = manager2.start()
  children2[0].emit('message', { type: 'bridge:ipc-ready' })
  await Promise.resolve()
  children2[0].emit('message', {
    type: 'bridge:ready',
    connectionEpoch: 2,
    assignedConnectionId: 'c2'
  })
  await p2

  const shutdownPromise = manager2.shutdown(6000)
  assert.equal(
    children2[0].posted.some((p) => p.message.type === 'bridge:shutdown'),
    true
  )
  t.mock.timers.tick(6000)
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve()
  }
  t.mock.timers.tick(500)
  await shutdownPromise
  assert.equal(children2[0].terminated, true)
})

void test('createSanitizedBridgeEnv strips LODY_APP_SERVER_HOST_SECRET and runner/invocation/ui tokens', async () => {
  const { createSanitizedBridgeEnv } = await loadBridgeManagerModule()
  const env = createSanitizedBridgeEnv({
    baseEnv: {
      PATH: '/usr/bin',
      LODY_APP_SERVER_HOST_SECRET: 'host-secret-value',
      LODY_APP_SERVER_RUNNER_TOKEN: 'runner-secret',
      LODY_APP_SERVER_INVOCATION_TOKEN: 'invocation-secret',
      LODY_APP_SERVER_UI_TOKEN: 'ui-secret',
      CUSTOM_HOST_SECRET: 'other-secret'
    },
    parentPid: 100,
    serviceName: 'lody-app-server-bridge',
    dataDir: '/tmp/lody-data'
  })
  assert.equal('LODY_APP_SERVER_HOST_SECRET' in env, false)
  assert.equal('LODY_APP_SERVER_RUNNER_TOKEN' in env, false)
  assert.equal('LODY_APP_SERVER_INVOCATION_TOKEN' in env, false)
  assert.equal('LODY_APP_SERVER_UI_TOKEN' in env, false)
  assert.equal('CUSTOM_HOST_SECRET' in env, false)
  assert.equal(env.PATH, '/usr/bin')
})

void test('bridge:disconnected marks isReady false, triggers reconnect, fires onBridgeRestarted, and reissues active window ports', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const restartedEpochs = []
  const children = []
  const portPairs = []

  class FakeMessageChannelMain {
    constructor() {
      const pair = makeFakePortPair()
      portPairs.push(pair)
      this.port1 = pair.port1
      this.port2 = pair.port2
    }
  }

  const loaded = await loadBridgeManagerModule()
  loaded.electronMock.MessageChannelMain = FakeMessageChannelMain

  let activeEpoch = 1
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-reconnect.sock',
      uiToken: 'tok-reconnect',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => {
      const child = new FakeUtilityChild(8000 + children.length)
      children.push(child)
      return child
    },
    subscribeChildProcessGone: () => () => {},
    onBridgeRestarted: () => {
      restartedEpochs.push(activeEpoch)
    }
  })

  const unregisterBroker = loaded.registerBridgePortBroker(manager, async () => ({
    accountId: 'acc-1',
    workspaceIds: ['ws-1'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }))

  try {
    const startPromise = manager.start()
    children[0].emit('message', { type: 'bridge:ipc-ready' })
    await Promise.resolve()
    children[0].emit('message', {
      type: 'bridge:ready',
      connectionEpoch: activeEpoch,
      assignedConnectionId: 'c-initial'
    })
    await startPromise
    assert.equal(manager.isReady, true)

    const sender = makeSender(55, { url: 'http://127.0.0.1:5173/' })
    const acquireListener = loaded.electronMock.ipcMain.listeners(
      APP_SERVER_BRIDGE_ACQUIRE_CHANNEL
    )[0]
    assert.ok(acquireListener)
    acquireListener({ sender, senderFrame: sender.mainFrame }, 'nonce-55')
    for (let i = 0; i < 16 && sender.sentMessages.length === 0; i += 1) {
      await Promise.resolve()
    }
    assert.equal(sender.sentMessages.length, 1)
    assert.equal(sender.sentMessages[0].channel, APP_SERVER_BRIDGE_PORT_CHANNEL)

    const configureMessages = () =>
      children[0].posted.filter((p) => p.message.type === 'bridge:configure')
    assert.equal(configureMessages().length, 1)

    children[0].emit('message', { type: 'bridge:disconnected', reason: 'uds_eof' })
    assert.equal(manager.isReady, false)

    t.mock.timers.tick(249)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(configureMessages().length, 1)

    t.mock.timers.tick(1)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(configureMessages().length, 2)

    activeEpoch = 2
    children[0].emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 2,
      assignedConnectionId: 'c-restarted'
    })
    assert.equal(manager.isReady, true)
    assert.deepEqual(restartedEpochs, [2])

    const reissued = await manager.reissueActiveWindowPorts()
    assert.equal(reissued, 1)
    assert.equal(sender.sentMessages.length, 2)
    assert.equal(sender.sentMessages[1].channel, APP_SERVER_BRIDGE_REISSUE_CHANNEL)
    const attachMessages = children[0].posted.filter((p) => p.message.type === 'attach-window')
    assert.equal(attachMessages.length, 2)
    assert.notEqual(attachMessages[1].message.portLeaseId, attachMessages[0].message.portLeaseId)
  } finally {
    unregisterBroker()
    t.mock.timers.reset()
    await manager.shutdown()
  }
})

void test('acquireWindowPort aborts and invalidates when account or renderer state changes mid-waitUntilReady', async () => {
  const loaded = await loadBridgeManagerModule()
  const pairHolder = []
  loaded.electronMock.MessageChannelMain = class {
    constructor() {
      const p = makeFakePortPair()
      pairHolder.push(p)
      this.port1 = p.port1
      this.port2 = p.port2
    }
  }
  const child = new FakeUtilityChild(9100)
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-race.sock',
      uiToken: 'tok-race',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => child,
    subscribeChildProcessGone: () => () => {}
  })

  let currentAccount = 'acc-1'
  const unregister = loaded.registerBridgePortBroker(
    manager,
    async () => ({
      accountId: currentAccount,
      workspaceIds: ['ws-1'],
      accountEpoch: currentAccount === 'acc-1' ? 1 : 2,
      workspaceEpoch: 1
    }),
    {
      allowedOrigins: new Set(['http://127.0.0.1:5173']),
      revalidateAcquire: ({ initialScope, currentScope }) =>
        initialScope.accountEpoch === currentScope.accountEpoch
    }
  )

  try {
    const startPromise = manager.start()
    child.emit('message', { type: 'bridge:ipc-ready' })

    const sender = makeSender(88, { url: 'http://127.0.0.1:5173/' })
    const acquireListener = loaded.electronMock.ipcMain.listeners(
      APP_SERVER_BRIDGE_ACQUIRE_CHANNEL
    )[0]
    assert.ok(acquireListener)
    acquireListener({ sender, senderFrame: sender.mainFrame }, 'nonce-88')

    currentAccount = 'acc-2'
    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 1,
      assignedConnectionId: 'c-late'
    })
    await startPromise
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(pairHolder.length, 0, 'must not allocate MessageChannel for stale account')
    assert.equal(
      child.posted.filter((p) => p.message.type === 'attach-window').length,
      0,
      'must not attach stale account scope to utilityProcess'
    )
    assert.equal(sender.sentMessages.length, 1)
    assert.deepEqual(plain(sender.sentMessages[0]), {
      channel: APP_SERVER_BRIDGE_PORT_CHANNEL,
      message: {
        nonce: 'nonce-88',
        ok: false,
        reason: 'scope_changed_while_waiting'
      },
      transfer: []
    })
  } finally {
    unregister()
    await manager.shutdown()
  }
})

void test('bridge:window-disconnected keeps bridge ready and reissues only the affected window port', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const loaded = await loadBridgeManagerModule()
  const child = new FakeUtilityChild(9200)
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-per-win.sock',
      uiToken: 'tok-per-win',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => child,
    createMessageChannel: () => makeFakePortPair(),
    subscribeChildProcessGone: () => () => {}
  })

  try {
    const startPromise = manager.start()
    child.emit('message', { type: 'bridge:ipc-ready' })
    await Promise.resolve()
    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 0,
      assignedConnectionId: 'app-server-bridge'
    })
    await startPromise

    const sender1 = makeSender(61, { url: 'http://127.0.0.1:5173/' })
    const sender2 = makeSender(62, { url: 'http://127.0.0.1:5173/' })
    const scope = { accountId: 'acc-1', workspaceIds: ['*'], accountEpoch: 1, workspaceEpoch: 1 }
    await manager.acquireWindowPort(
      { sender: sender1, senderFrame: sender1.mainFrame },
      'nonce-61',
      scope
    )
    await manager.acquireWindowPort(
      { sender: sender2, senderFrame: sender2.mainFrame },
      'nonce-62',
      scope
    )

    const attach1 = child.posted.find(
      (p) => p.message.type === 'attach-window' && p.message.windowId === 61
    )
    assert.ok(attach1)
    const ready = {
      type: 'bridge:window-ready',
      windowId: 61,
      portLeaseId: attach1.message.portLeaseId,
      connectionEpoch: 2,
      assignedConnectionId: 'server-connection-a'
    }
    assert.equal(manager.windowConnectionId(sender1), undefined)
    child.emit('message', ready)
    assert.equal(manager.windowConnectionId(sender1), 'server-connection-a')
    assert.equal(manager.windowConnectionId(makeSender(61)), undefined)
    assert.equal(manager.windowConnectionId(sender2), undefined)

    child.emit('message', {
      type: 'bridge:window-disconnected',
      windowId: 61,
      portLeaseId: attach1.message.portLeaseId,
      reason: 'socket_closed'
    })
    assert.equal(manager.isReady, true, 'single-window disconnect must keep bridgeReady true')
    assert.equal(manager.windowConnectionId(sender1), undefined)

    t.mock.timers.tick(250)
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(sender1.sentMessages.length, 2, 'window 1 should receive a reissued port')
    assert.equal(sender1.sentMessages[1].channel, APP_SERVER_BRIDGE_REISSUE_CHANNEL)
    assert.equal(sender2.sentMessages.length, 1, 'window 2 must not be reissued')
    child.emit('message', ready)
    assert.equal(manager.windowConnectionId(sender1), undefined)
    const reissued = child.posted.findLast(
      (p) => p.message.type === 'attach-window' && p.message.windowId === 61
    )
    child.emit('message', {
      ...ready,
      portLeaseId: reissued.message.portLeaseId,
      assignedConnectionId: 'server-connection-b'
    })
    assert.equal(manager.windowConnectionId(sender1), 'server-connection-b')
    sender1.emit('did-navigate')
    assert.equal(manager.windowConnectionId(sender1), undefined)
  } finally {
    t.mock.timers.reset()
    await manager.shutdown()
  }
})

test('retryRecovery resets tripped circuit breaker, spawns fresh bridge, and triggers restart callback', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const loaded = await loadBridgeManagerModule()
  const children = []
  const recoveryEvents = []
  let restartedCount = 0

  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    resolveConfig: () => ({
      endpoint: '/tmp/lody-retry.sock',
      uiToken: 'tok-retry',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => {
      const child = new FakeUtilityChild(9300 + children.length)
      children.push(child)
      return child
    },
    subscribeChildProcessGone: () => () => {},
    onRecoveryRequired: (ev) => recoveryEvents.push(ev),
    onBridgeRestarted: () => {
      restartedCount += 1
    }
  })

  try {
    const startPromise = manager.start()
    children[0].emit('message', { type: 'bridge:ipc-ready' })
    await Promise.resolve()
    children[0].emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 1,
      assignedConnectionId: 'c1'
    })
    await startPromise

    children[0].emit('exit', 1)
    t.mock.timers.tick(250)
    children[1].emit('exit', 1)
    t.mock.timers.tick(1000)
    children[2].emit('exit', 1)

    assert.equal(manager.isCircuitBreakerTripped, true)
    assert.equal(recoveryEvents.length, 1)

    const retryPromise = manager.retryRecovery()
    assert.equal(manager.isCircuitBreakerTripped, false)
    assert.equal(children.length, 4)
    children[3].emit('message', { type: 'bridge:ipc-ready' })
    await Promise.resolve()
    children[3].emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 2,
      assignedConnectionId: 'c2'
    })
    await retryPromise

    assert.equal(manager.isReady, true)
    assert.equal(restartedCount, 1)
  } finally {
    t.mock.timers.reset()
    await manager.shutdown()
  }
})

void test('bridge:ready with connectionEpoch 0 does not reset socket reconnect backoff; bridge:window-ready resets it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const loaded = await loadBridgeManagerModule()
  const children = []
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-backoff.sock',
      uiToken: 'tok-backoff',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => {
      const child = new FakeUtilityChild(9400 + children.length)
      children.push(child)
      return child
    },
    createMessageChannel: () => makeFakePortPair(),
    subscribeChildProcessGone: () => () => {}
  })
  const sender = makeSender(71, { url: 'http://127.0.0.1:5173/' })

  try {
    const startPromise = manager.start()
    const child = children[0]
    const configureCount = () =>
      child.posted.filter((p) => p.message.type === 'bridge:configure').length
    child.emit('message', { type: 'bridge:ipc-ready' })
    await Promise.resolve()
    assert.equal(configureCount(), 1)
    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 0,
      assignedConnectionId: 'app-server-bridge'
    })
    await startPromise

    await manager.acquireWindowPort({ sender, senderFrame: sender.mainFrame }, 'nonce-71', {
      accountId: 'acc-1',
      workspaceIds: ['*'],
      accountEpoch: 1,
      workspaceEpoch: 1
    })
    const attach = child.posted.find((p) => p.message.type === 'attach-window')
    assert.ok(attach)

    // First disconnect -> 250ms backoff
    child.emit('message', { type: 'bridge:disconnected', reason: 'uds_eof' })
    t.mock.timers.tick(250)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(configureCount(), 2)

    // Epoch 0 bridge:ready (before actual socket handshake) must NOT reset reconnectAttempts.
    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 0,
      assignedConnectionId: 'app-server-bridge'
    })
    child.emit('message', { type: 'bridge:disconnected', reason: 'uds_eof' })
    t.mock.timers.tick(250)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(configureCount(), 2)
    t.mock.timers.tick(750)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(configureCount(), 3)

    // Real window connection resets backoff back to 250ms.
    child.emit('message', {
      type: 'bridge:window-ready',
      windowId: 71,
      portLeaseId: attach.message.portLeaseId,
      connectionEpoch: 1
    })
    child.emit('message', { type: 'bridge:disconnected', reason: 'uds_eof' })
    t.mock.timers.tick(250)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(configureCount(), 4)
  } finally {
    t.mock.timers.reset()
    await manager.shutdown()
  }
})

void test('shutdown detaches window listeners and clears instancesByServiceName on exit and shutdown', async () => {
  const loaded = await loadBridgeManagerModule()
  const children = []
  const goneEmitter = new EventEmitter()
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    zombieProbeDelayMs: 0,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-cleanup.sock',
      uiToken: 'tok-cleanup',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => {
      const child = new FakeUtilityChild(9500 + children.length)
      children.push(child)
      return child
    },
    createMessageChannel: () => makeFakePortPair(),
    subscribeChildProcessGone: (listener) => {
      goneEmitter.on('gone', listener)
      return () => goneEmitter.off('gone', listener)
    }
  })

  const startPromise = manager.start()
  children[0].emit('message', { type: 'bridge:ipc-ready' })
  await Promise.resolve()
  children[0].emit('message', {
    type: 'bridge:ready',
    connectionEpoch: 1,
    assignedConnectionId: 'c1'
  })
  await startPromise

  const sender = makeSender(81, { url: 'http://127.0.0.1:5173/' })
  await manager.acquireWindowPort({ sender, senderFrame: sender.mainFrame }, 'nonce-81', {
    accountId: 'acc-1',
    workspaceIds: ['*'],
    accountEpoch: 1,
    workspaceEpoch: 1
  })
  assert.equal(sender.listenerCount('did-navigate'), 1)
  assert.equal(sender.listenerCount('render-process-gone'), 1)
  assert.equal(sender.listenerCount('destroyed'), 1)

  // Fatal child-process-gone correlates and removes the instance entry.
  assert.equal(manager.instancesByServiceName.size, 1)
  goneEmitter.emit('gone', {
    type: 'Utility',
    reason: 'launch-failed',
    exitCode: 1,
    serviceName: 'lody-app-server-bridge-1'
  })
  assert.equal(manager.instancesByServiceName.size, 0)

  await manager.shutdown()
  assert.equal(sender.listenerCount('did-navigate'), 0)
  assert.equal(sender.listenerCount('render-process-gone'), 0)
  assert.equal(sender.listenerCount('destroyed'), 0)
  assert.equal(manager.activeWindows.size, 0)
  assert.equal(manager.instancesByServiceName.size, 0)
})

void test('workspace-scoped updateAccessFence reissues only fenced windows from bridge:access-fence-applied', async () => {
  const loaded = await loadBridgeManagerModule()
  loaded.electronMock.MessageChannelMain = class {
    constructor() {
      const p = makeFakePortPair()
      this.port1 = p.port1
      this.port2 = p.port2
    }
  }
  const child = new FakeUtilityChild(9600)
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-scoped-fence.sock',
      uiToken: 'tok-scoped-fence',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => child,
    subscribeChildProcessGone: () => () => {}
  })

  try {
    const startPromise = manager.start()
    child.emit('message', { type: 'bridge:ipc-ready' })
    await Promise.resolve()
    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 1,
      assignedConnectionId: 'c-scoped'
    })
    await startPromise

    const senderA = makeSender(101, { url: 'http://127.0.0.1:5173/' })
    const senderB = makeSender(102, { url: 'http://127.0.0.1:5173/' })
    await manager.acquireWindowPort({ sender: senderA, senderFrame: senderA.mainFrame }, 'n-101', {
      accountId: 'acc-1',
      workspaceIds: ['*'],
      accountEpoch: 1,
      workspaceEpoch: 1
    })
    await manager.acquireWindowPort({ sender: senderB, senderFrame: senderB.mainFrame }, 'n-102', {
      accountId: 'acc-1',
      workspaceIds: ['*'],
      accountEpoch: 1,
      workspaceEpoch: 1
    })
    assert.equal(senderA.sentMessages.length, 1)
    assert.equal(senderB.sentMessages.length, 1)

    manager.updateAccessFence(1, 2, 'member_removed', 'ws-a')
    const fenceMsg = child.posted.find((p) => p.message.type === 'bridge:access-fence')
    assert.deepEqual(
      { ...fenceMsg?.message },
      {
        type: 'bridge:access-fence',
        accountEpoch: 1,
        workspaceEpoch: 2,
        reason: 'member_removed',
        workspaceId: 'ws-a'
      }
    )
    assert.equal(manager.activeWindows.get(101).scope.workspaceEpoch, 2)
    assert.equal(manager.activeWindows.get(102).scope.workspaceEpoch, 2)

    child.emit('message', {
      type: 'bridge:access-fence-applied',
      accountEpoch: 1,
      workspaceEpoch: 2,
      fencedWindowIds: [101],
      workspaceId: 'ws-a',
      reason: 'member_removed'
    })
    await new Promise((r) => setImmediate(r))

    assert.equal(senderA.sentMessages.length, 2)
    assert.equal(senderA.sentMessages[1].channel, APP_SERVER_BRIDGE_REISSUE_CHANNEL)
    assert.equal(senderB.sentMessages.length, 1, 'unaffected window must not get replacement port')
  } finally {
    await manager.shutdown()
  }
})

void test('acquireWindowPort allows in-app hash navigation during waitUntilReady while rejecting cross-origin, path, and query navigation', async () => {
  const loaded = await loadBridgeManagerModule()
  const child = new FakeUtilityChild(9401)
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-hash-nav.sock',
      uiToken: 'tok-hash-nav',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => child,
    createMessageChannel: () => makeFakePortPair(),
    subscribeChildProcessGone: () => () => {}
  })

  try {
    const startPromise = manager.start()
    child.emit('message', { type: 'bridge:ipc-ready' })

    const scope = { accountId: 'acc-1', workspaceIds: ['ws-1'], accountEpoch: 1, workspaceEpoch: 1 }
    const hashSender = makeSender(201, { url: 'http://127.0.0.1:5173/#/' })
    const crossOriginSender = makeSender(202, { url: 'http://127.0.0.1:5173/#/' })
    const pathSender = makeSender(203, { url: 'http://127.0.0.1:5173/index.html#/' })
    const querySender = makeSender(204, { url: 'http://127.0.0.1:5173/index.html?a=1#/' })

    const hashAcquire = manager.acquireWindowPort(
      { sender: hashSender, senderFrame: hashSender.mainFrame },
      'nonce-hash',
      scope,
      () => scope
    )
    const crossOriginAcquire = manager.acquireWindowPort(
      { sender: crossOriginSender, senderFrame: crossOriginSender.mainFrame },
      'nonce-cross-origin',
      scope,
      () => scope
    )
    const pathAcquire = manager.acquireWindowPort(
      { sender: pathSender, senderFrame: pathSender.mainFrame },
      'nonce-path',
      scope,
      () => scope
    )
    const queryAcquire = manager.acquireWindowPort(
      { sender: querySender, senderFrame: querySender.mainFrame },
      'nonce-query',
      scope,
      () => scope
    )

    // Mutate URLs while waiting for bridge:ready.
    hashSender.mainFrame.url = 'http://127.0.0.1:5173/#/local-selfhost/chat?tab=sessions'
    crossOriginSender.mainFrame.url = 'https://evil.example/#/local-selfhost/chat'
    pathSender.mainFrame.url = 'http://127.0.0.1:5173/other.html#/'
    querySender.mainFrame.url = 'http://127.0.0.1:5173/index.html?a=2#/'

    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 1,
      assignedConnectionId: 'c-hash-nav'
    })
    await startPromise

    const [hashRes, crossOriginRes, pathRes, queryRes] = await Promise.all([
      hashAcquire,
      crossOriginAcquire,
      pathAcquire,
      queryAcquire
    ])

    assert.deepEqual(plain(hashRes), { ok: true, windowId: 201 })
    assert.equal(hashSender.sentMessages.length, 1)
    assert.equal(hashSender.sentMessages[0].channel, APP_SERVER_BRIDGE_PORT_CHANNEL)
    assert.equal(hashSender.sentMessages[0].message, 'nonce-hash')
    assert.equal(hashSender.sentMessages[0].transfer.length, 1)

    assert.deepEqual(plain(crossOriginRes), { ok: false, reason: 'origin_not_allowlisted' })
    assert.equal(crossOriginSender.sentMessages.length, 0)

    assert.deepEqual(plain(pathRes), { ok: false, reason: 'sender_navigated_while_waiting' })
    assert.equal(pathSender.sentMessages.length, 0)

    assert.deepEqual(plain(queryRes), { ok: false, reason: 'sender_navigated_while_waiting' })
    assert.equal(querySender.sentMessages.length, 0)

    const attachedIds = child.posted
      .filter((p) => p.message.type === 'attach-window')
      .map((p) => p.message.windowId)
    assert.deepEqual(attachedIds, [201])
  } finally {
    await manager.shutdown()
  }
})

void test('scope change mid-waitUntilReady rejects renderer connect immediately without 15s timeout and never transfers old-scope port', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const loaded = await loadBridgeManagerModule()
  const { acquireBridgePortWithIpc } = await import('../../preload/app-server-bridge.ts')
  const { AppServerBridgeClient } = await import('../../renderer/src/app-server-bridge-client.ts')

  const child = new FakeUtilityChild(9402)
  const portPairs = []
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-scope-reacquire.sock',
      uiToken: 'tok-scope-reacquire',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => child,
    createMessageChannel: () => {
      const pair = makeFakePortPair()
      pair.port1.start = () => {}
      pair.port1.postMessage = () => {}
      portPairs.push(pair)
      return pair
    },
    subscribeChildProcessGone: () => () => {}
  })

  let currentScope = {
    accountId: 'acc-1',
    workspaceIds: ['ws-1', 'ws-2'],
    accountEpoch: 1,
    workspaceEpoch: 1
  }
  const unregister = loaded.registerBridgePortBroker(manager, async () => ({
    ...currentScope,
    workspaceIds: [...currentScope.workspaceIds]
  }))

  // Wire Main -> Preload -> Renderer Main World in-process using real preload + client code.
  const ipcRendererListeners = new Map()
  const winListeners = new Set()
  const targetWindow = {
    addEventListener: (_type, fn) => winListeners.add(fn),
    removeEventListener: (_type, fn) => winListeners.delete(fn),
    postMessage: (data, _origin, transfer = []) => {
      for (const fn of [...winListeners]) {
        fn({ source: targetWindow, data, ports: transfer })
      }
    }
  }
  const sender = makeSender(210, { url: 'http://127.0.0.1:5173/#/' })
  const origPost = sender.postMessage
  sender.postMessage = (channel, message, transfer = []) => {
    origPost(channel, message, transfer)
    const handlers = [...(ipcRendererListeners.get(channel) ?? [])]
    for (const fn of handlers) {
      fn({ ports: transfer }, message)
    }
  }
  const ipcRendererMock = {
    on: (ch, fn) => {
      const set = ipcRendererListeners.get(ch) ?? new Set()
      set.add(fn)
      ipcRendererListeners.set(ch, set)
    },
    removeListener: (ch, fn) => {
      ipcRendererListeners.get(ch)?.delete(fn)
    },
    send: (ch, nonce) => {
      const listeners = loaded.electronMock.ipcMain.listeners(ch)
      for (const fn of listeners) {
        fn({ sender, senderFrame: sender.mainFrame }, nonce)
      }
    }
  }

  const client = new AppServerBridgeClient({ targetWindow })
  try {
    const startPromise = manager.start()
    child.emit('message', { type: 'bridge:ipc-ready' })

    // Attempt 1 starts while bridge is still starting under acc-1.
    const firstAttempt = client.connect((nonce) =>
      acquireBridgePortWithIpc(ipcRendererMock, targetWindow, nonce)
    )
    let firstError = null
    const settledFirst = firstAttempt.catch((err) => {
      firstError = err
    })

    // Account switches (acc-1 -> acc-2) AND workspace scope narrows while waiting!
    currentScope = {
      accountId: 'acc-2',
      workspaceIds: ['ws-2'],
      accountEpoch: 2,
      workspaceEpoch: 2
    }
    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 1,
      assignedConnectionId: 'c-scope-reacquire'
    })
    await startPromise
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
    }

    // Without advancing the 15s timer AT ALL, Attempt 1 must already have rejected!
    assert.ok(firstError, 'Attempt 1 must reject immediately without waiting 15s')
    assert.doesNotMatch(firstError.message, /Timed out/i)
    assert.equal(firstError.reason, 'scope_changed_while_waiting')
    await settledFirst

    // Security invariant: ZERO ports created or attached for old acc-1 scope, and preload listener cleaned up.
    assert.equal(portPairs.length, 0, 'must not create a MessageChannel for stale scope')
    assert.equal(
      child.posted.filter((p) => p.message.type === 'attach-window').length,
      0,
      'must not attach old acc-1 scope to utilityProcess'
    )
    assert.equal(
      sender.sentMessages.every((m) => (m.transfer ?? []).length === 0),
      true,
      'rejection must never transfer a MessagePort'
    )
    assert.equal(
      ipcRendererListeners.get(APP_SERVER_BRIDGE_PORT_CHANNEL)?.size ?? 0,
      0,
      'preload listener must unregister on rejection'
    )

    // Attempt 2 re-acquires immediately with fresh nonce -> gets ONLY acc-2 / ws-2 scope.
    await client.connect((nonce) => acquireBridgePortWithIpc(ipcRendererMock, targetWindow, nonce))
    assert.equal(client.isConnected, true)
    const attaches = child.posted.filter((p) => p.message.type === 'attach-window')
    assert.equal(attaches.length, 1)
    assert.deepEqual(plain(attaches[0].message.scope), {
      accountId: 'acc-2',
      workspaceIds: ['ws-2'],
      accountEpoch: 2,
      workspaceEpoch: 2
    })
  } finally {
    client.close('test_done')
    unregister()
    t.mock.timers.reset()
    await manager.shutdown()
  }
})

void test('workspace scope revocation and post-resolveLatestScope navigation never attach stale port', async () => {
  const loaded = await loadBridgeManagerModule()
  const child = new FakeUtilityChild(9403)
  const manager = new loaded.AppServerBridgeManager({
    shutdownGraceMs: 20,
    senderValidation: { allowedOrigins: new Set(['http://127.0.0.1:5173']) },
    resolveConfig: () => ({
      endpoint: '/tmp/lody-ws-revoke.sock',
      uiToken: 'tok-ws-revoke',
      accountEpoch: 1,
      workspaceEpoch: 1
    }),
    forkUtilityProcess: () => child,
    createMessageChannel: () => makeFakePortPair(),
    subscribeChildProcessGone: () => () => {}
  })

  try {
    const startPromise = manager.start()
    child.emit('message', { type: 'bridge:ipc-ready' })

    // 1) Same account, workspace revoked mid-wait -> rejected with port-less notice, zero attach.
    const wsSender = makeSender(220, { url: 'http://127.0.0.1:5173/#/ws-1/chat' })
    let wsList = ['ws-1', 'ws-2']
    let wsEpoch = 1
    const wsAcquire = manager.acquireWindowPort(
      { sender: wsSender, senderFrame: wsSender.mainFrame },
      'nonce-ws-revoke',
      { accountId: 'acc-1', workspaceIds: ['ws-1', 'ws-2'], accountEpoch: 1, workspaceEpoch: 1 },
      () => ({
        accountId: 'acc-1',
        workspaceIds: [...wsList],
        accountEpoch: 1,
        workspaceEpoch: wsEpoch
      })
    )
    wsList = ['ws-2']
    wsEpoch = 2

    // 2) Cross-origin navigation happening WHILE async resolveLatestScope is awaiting.
    const navSender = makeSender(221, { url: 'http://127.0.0.1:5173/#/' })
    let resolveAsyncScope
    const navAcquire = manager.acquireWindowPort(
      { sender: navSender, senderFrame: navSender.mainFrame },
      'nonce-post-scope-nav',
      { accountId: 'acc-1', workspaceIds: ['ws-2'], accountEpoch: 1, workspaceEpoch: 2 },
      () =>
        new Promise((resolve) => {
          resolveAsyncScope = resolve
        })
    )

    child.emit('message', {
      type: 'bridge:ready',
      connectionEpoch: 1,
      assignedConnectionId: 'c-ws-revoke'
    })
    await startPromise
    await Promise.resolve()

    navSender.mainFrame.url = 'https://evil.example/#/'
    resolveAsyncScope({
      accountId: 'acc-1',
      workspaceIds: ['ws-2'],
      accountEpoch: 1,
      workspaceEpoch: 2
    })

    const [wsRes, navRes] = await Promise.all([wsAcquire, navAcquire])
    assert.deepEqual(plain(wsRes), { ok: false, reason: 'scope_changed_while_waiting' })
    assert.equal(wsSender.sentMessages.length, 1)
    assert.deepEqual(plain(wsSender.sentMessages[0]), {
      channel: APP_SERVER_BRIDGE_PORT_CHANNEL,
      message: {
        nonce: 'nonce-ws-revoke',
        ok: false,
        reason: 'scope_changed_while_waiting'
      },
      transfer: []
    })

    assert.deepEqual(plain(navRes), { ok: false, reason: 'origin_not_allowlisted' })
    assert.equal(navSender.sentMessages.length, 0)
    assert.equal(child.posted.filter((p) => p.message.type === 'attach-window').length, 0)
  } finally {
    await manager.shutdown()
  }
})
