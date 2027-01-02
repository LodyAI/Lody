import { isTrustedProductRendererUrl } from './product-renderer-url.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isClientLossProbeChannel,
  isIpcInvokeChannel,
  isNextIpcInvokeChannel
} from '../../preload/ipc-invoke-policy.ts'

void test('invoke policy allows methods only within renderer-facing service groups', () => {
  assert.equal(isIpcInvokeChannel('auth.getSession'), true)
  // Full @IpcMethod() parity for E2eeIpc is verified dynamically in e2ee-account-runtime.test.mjs.
  assert.equal(isIpcInvokeChannel('e2ee.open'), true)
  for (const method of [
    'sign',
    'exportKey',
    'createDevice',
    'deviceCredential',
    'promoteMember',
    'memberScope',
    'installMemberJoin',
    'unknown'
  ])
    assert.equal(isIpcInvokeChannel(`e2ee.${method}`), false)
  assert.equal(isIpcInvokeChannel('cli.methodAddedWithoutASecondAllowlist'), true)
  assert.equal(isIpcInvokeChannel('syncLogs.listRecent'), true)
  assert.equal(isIpcInvokeChannel('syncLogs.exportLog'), true)
  assert.equal(isIpcInvokeChannel('lodyAuth:getSession'), false)
  assert.equal(isIpcInvokeChannel('unknown.getState'), false)
  assert.equal(isIpcInvokeChannel('cli.restart.extra'), false)
  for (const channel of [
    'app.notifyRendererMounted',
    'app.openWindow',
    'app.setNavigationRailVisible'
  ]) {
    assert.equal(isNextIpcInvokeChannel(channel, false), true)
    assert.equal(isNextIpcInvokeChannel(channel, true), true)
  }
  for (const channel of [
    'app.openExternalUrl',
    'app.setWindowBadge',
    'localProjects.chooseNextDirectory'
  ]) {
    assert.equal(isNextIpcInvokeChannel(channel, false), true)
    assert.equal(isNextIpcInvokeChannel(channel, true), false)
  }
  for (const channel of [
    'auth.startLogin',
    'auth.cancelLogin',
    'auth.signOut',
    'auth.getLoginState'
  ]) {
    assert.equal(isNextIpcInvokeChannel(channel, false), false)
    assert.equal(isNextIpcInvokeChannel(channel, true), true)
  }
  for (const channel of [
    'auth.getSession',
    'auth.convexToken',
    'auth.signInWithDevEmailPassword',
    'cli.getState',
    'e2ee.open',
    'e2ee.seal',
    'localProjects.selectDirectory',
    'localProjects.control',
    'machineRpc.send',
    'app.requestRendererReload'
  ]) {
    assert.equal(isNextIpcInvokeChannel(channel, false), false)
    assert.equal(isNextIpcInvokeChannel(channel, true), false)
  }
})

void test('admits the E2E client-loss probe only with the argument main passes when it registered it', () => {
  const flag = '--lody-e2ee-client-loss-probe'
  for (const channel of ['e2ee.inspectClientLoss', 'e2ee.clientLossEffects']) {
    assert.equal(isClientLossProbeChannel(channel, ['electron', 'app']), false)
    assert.equal(isClientLossProbeChannel(channel, ['electron', 'app', flag]), true)
  }
  assert.equal(isClientLossProbeChannel('e2ee.seal', ['electron', flag]), false)
  // The ordinary invoke policy never lists it: production preload rejects the channel.
  assert.equal(isIpcInvokeChannel('e2ee.inspectClientLoss'), false)
})

// Exercise actual decorator registration and a privileged CLI handler with synthetic windows.
void test('privileged IPC rejects browser views, iframes and unknown windows before changing CLI state', async () => {
  const { readFile } = await import('node:fs/promises')
  const { runInNewContext } = await import('node:vm')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const ts = require('typescript')
  const handlers = new Map()
  const sends = new Map()
  const windows = new Map()
  const productWindows = new Set()
  const electron = {
    BrowserWindow: { fromWebContents: (sender) => windows.get(sender) },
    ipcMain: {
      on: (channel, handler) => sends.set(channel, handler),
      handle: (channel, handler) => handlers.set(channel, handler)
    }
  }
  const load = async (
    relative,
    deps,
    env = {},
    platform = 'linux',
    mainDirectory = '/app/out/main'
  ) => {
    const exports = {}
    runInNewContext(
      ts.transpileModule(await readFile(new URL(relative, import.meta.url), 'utf8'), {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.CommonJS,
          experimentalDecorators: true
        }
      }).outputText,
      {
        exports,
        URL,
        __dirname: mainDirectory,
        __LODY_NEXT_BUILD__: env.LODY_NEXT === '1',
        __LODY_NEXT_CLOUD_BUILD__: env.LODY_NEXT_CLOUD === '1',
        process: { env, platform },
        console,
        require: (id) => (Object.hasOwn(deps, id) ? deps[id] : require(id))
      }
    )
    return exports
  }
  const decoratorSource = await readFile(require.resolve('electron-ipc-decorator'), 'utf8')
  const decoratorExports = {}
  runInNewContext(decoratorSource, {
    exports: decoratorExports,
    require: (id) => (id === 'electron' ? electron : require(id)),
    console
  })
  const senderGuard = await load('./assert-sender.ts', {
    electron,
    '../window-state': { productWindows },
    './product-renderer-url': { isTrustedProductRendererUrl },
    '../../preload/ipc-invoke-policy': { isNextIpcInvokeChannel }
  })
  const service = await load('./product-window-ipc-service.ts', {
    'electron-ipc-decorator': decoratorExports,
    './assert-sender': senderGuard,
    electron
  })
  let running = true
  const cli = await load('./services/cli-ipc.ts', {
    'electron-ipc-decorator': decoratorExports,
    '../product-window-ipc-service': service,
    '../ipc-service-deps': {
      getIpcServiceDeps: () => ({
        cliService: {
          attachCliStateSender() {},
          terminateAutoStart: () => {
            running = false
            return { stopped: true }
          }
        }
      })
    }
  })
  new cli.CliIpc()
  const remoteControls = []
  const controls = await load('./services/session-control-ipc.ts', {
    'electron-ipc-decorator': decoratorExports,
    '../product-window-ipc-service': service,
    '../assert-sender': senderGuard,
    '@lody/shared/local-machine-rpc': await import('@lody/shared/local-machine-rpc'),
    '@lody/shared/automations': await import('@lody/shared/automations'),
    '@lody/shared/electron-ipc': await import('@lody/shared/electron-ipc'),
    '../ipc-service-deps': {
      getIpcServiceDeps: () => ({
        cliService: {
          sendRemoteSessionControl(request) {
            remoteControls.push(request)
            return { ok: true }
          }
        }
      })
    }
  })
  new controls.SessionControlIpc()
  const { EventEmitter } = await import('node:events')
  let nextSenderId = 1
  const window = () => {
    const sender = new EventEmitter()
    sender.id = nextSenderId++
    sender.mainFrame = { url: 'file:///app/out/renderer/index.html' }
    sender.isDestroyed = () => false
    sender.send = (channel, value) => sender.emit(channel, value)
    const owner = { webContents: sender, isDestroyed: () => false }
    windows.set(sender, owner)
    productWindows.add(owner)
    return { sender, senderFrame: sender.mainFrame }
  }
  service.onProductWindowMessage('terminal.input', () => {
    running = false
  })
  const primary = window()
  const auxiliary = window()
  const nextGuard = await load(
    './assert-sender.ts',
    {
      electron,
      '../window-state': { productWindows },
      './product-renderer-url': { isTrustedProductRendererUrl },
      '../../preload/ipc-invoke-policy': { isNextIpcInvokeChannel }
    },
    { LODY_NEXT: '1' }
  )
  const nextCloudGuard = await load(
    './assert-sender.ts',
    {
      electron,
      '../window-state': { productWindows },
      './product-renderer-url': { isTrustedProductRendererUrl },
      '../../preload/ipc-invoke-policy': { isNextIpcInvokeChannel }
    },
    { LODY_NEXT: '1', LODY_NEXT_CLOUD: '1' }
  )
  for (const channel of [
    'localProjects.selectDirectory',
    'localProjects.control',
    'machineRpc.send'
  ]) {
    senderGuard.assertProductWindowSender(primary, channel)
    assert.throws(() => nextGuard.assertProductWindowSender(primary, channel), /untrusted renderer/)
    assert.throws(
      () => nextCloudGuard.assertProductWindowSender(primary, channel),
      /untrusted renderer/
    )
  }
  for (const channel of [
    'auth.getSession',
    'auth.convexToken',
    'auth.signInWithDevEmailPassword',
    'cli.terminate',
    'e2ee.open'
  ]) {
    assert.throws(() => nextGuard.assertProductWindowSender(primary, channel), /untrusted renderer/)
    assert.throws(
      () => nextCloudGuard.assertProductWindowSender(primary, channel),
      /untrusted renderer/
    )
  }
  for (const channel of [
    'app.notifyRendererMounted',
    'app.openWindow',
    'app.setNavigationRailVisible'
  ]) {
    nextGuard.assertProductWindowSender(primary, channel)
    nextCloudGuard.assertProductWindowSender(primary, channel)
  }
  nextGuard.assertProductWindowSender(primary, 'app.openExternalUrl')
  assert.throws(
    () => nextCloudGuard.assertProductWindowSender(primary, 'app.openExternalUrl'),
    /untrusted renderer/
  )
  nextGuard.assertProductWindowSender(primary, 'app.setWindowBadge')
  assert.throws(
    () => nextCloudGuard.assertProductWindowSender(primary, 'app.setWindowBadge'),
    /untrusted renderer/
  )
  for (const channel of [
    'auth.startLogin',
    'auth.cancelLogin',
    'auth.signOut',
    'auth.getLoginState'
  ]) {
    assert.throws(() => nextGuard.assertProductWindowSender(primary, channel), /untrusted renderer/)
    nextCloudGuard.assertProductWindowSender(primary, channel)
  }
  const picker = 'localProjects.chooseNextDirectory'
  assert.throws(() => senderGuard.assertProductWindowSender(primary, picker), /untrusted renderer/)
  assert.throws(
    () => nextCloudGuard.assertProductWindowSender(primary, picker),
    /untrusted renderer/
  )
  nextGuard.assertProductWindowSender(primary, picker)
  const unverifiedLocal = { sender: primary.sender, senderFrame: primary.senderFrame }
  senderGuard.assertProductWindowSender(unverifiedLocal)
  assert.throws(() => nextGuard.assertProductWindowSender(unverifiedLocal), /untrusted renderer/)
  nextGuard.assertProductWindowSender(unverifiedLocal, 'app.openWindow')
  nextGuard.assertProductWindowSender(unverifiedLocal)
  const unverifiedCloud = { sender: primary.sender, senderFrame: primary.senderFrame }
  assert.throws(
    () => nextCloudGuard.assertProductWindowSender(unverifiedCloud),
    /untrusted renderer/
  )
  nextCloudGuard.assertProductWindowSender(unverifiedCloud, 'auth.startLogin')
  nextCloudGuard.assertProductWindowSender(unverifiedCloud)
  assert.throws(
    () =>
      nextGuard.assertProductWindowSender(
        {
          sender: primary.sender,
          senderFrame: auxiliary.senderFrame
        },
        picker
      ),
    /untrusted renderer/
  )
  const unknown = window()
  productWindows.delete(windows.get(unknown.sender))
  const view = { mainFrame: { url: 'https://example.com' } }
  windows.set(view, windows.get(primary.sender))
  for (const event of [
    unknown,
    { sender: view, senderFrame: view.mainFrame },
    { ...primary, senderFrame: { url: primary.senderFrame.url } },
    { ...primary, senderFrame: { url: 'https://example.com' } }
  ]) {
    await assert.rejects(handlers.get('cli.terminate')(event), /untrusted renderer/)
    assert.equal(running, true)
    sends.get('terminal.input')(event, { data: 'synthetic' })
    assert.equal(running, true)
  }
  const remote = handlers.get('sessionControl.remote')
  const stop = {
    workspaceId: 'ws',
    machineId: 'there',
    method: 'session/cancel',
    params: { sessionId: 's', turnId: 't' }
  }
  await assert.rejects(remote(unknown, stop), /untrusted renderer/)
  await assert.rejects(remote(primary, { ...stop, requesterUserId: 'owner' }))
  await assert.rejects(
    remote(primary, { ...stop, params: { intent: 'opaque', requestToken: 'forged' } })
  )
  await assert.rejects(
    remote(primary, {
      ...stop,
      method: 'session/withdraw-input',
      params: {
        sessionId: 's',
        userId: 'owner',
        requesterSessionId: 'claimed',
        userTurnId: 'u'
      }
    })
  )
  assert.equal(remoteControls.length, 0)
  await remote(primary, stop)
  assert.deepEqual(remoteControls, [stop])
  for (const event of [primary, auxiliary]) {
    running = true
    await handlers.get('cli.terminate')(event)
    assert.equal(running, false)
    running = true
    sends.get('terminal.input')(event, { data: 'synthetic' })
    assert.equal(running, false)
  }
  const { mkdir, mkdtemp, rm, writeFile, readFile: readText } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const nativeRepo = await import('@lody/shared/node/native-repo')
  const nativeRoostClient = await import('@lody/shared/node/native-roost-client')
  const nativeRoostSession = await import('@lody/shared/node/native-roost-session')
  const nativeMeta = await import('@lody/shared/node/native-workspace-meta')
  const nativeIpc = await import('@lody/shared/native-workspace-meta-ipc')
  const nativeFlockDocs = await import('@lody/shared/node/native-flock-docs')
  const nativeDocs = await import('@lody/shared/node/native-docs')
  const nativeConversationSearch = await import('@lody/shared/node/native-conversation-search')
  const shared = await import('@lody/shared')
  const shortcutHandoff = await import('@lody/shared/node/native-shortcut-handoff')
  const { LoroDoc } = createRequire(
    new URL('../../../../../packages/shared/package.json', import.meta.url)
  )('loro-crdt')
  const registryProtocol = {
    '@lody/shared/electron-ipc': await import('@lody/shared/electron-ipc'),
    '@lody/shared/local-loro-data-plane': await import('@lody/shared/local-loro-data-plane'),
    '@lody/shared/terminal-protocol': await import('@lody/shared/terminal-protocol')
  }
  const fixtureDir = await mkdtemp(join(tmpdir(), 'lody-native-meta-ipc-'))
  const nativeDir = join(fixtureDir, 'engine')
  const handoffDir = join(fixtureDir, 'shortcut-handoff')
  const hostScript = fileURLToPath(
    new URL('../../../../../packages/shared/tests/fixtures/native-repo-host.mjs', import.meta.url)
  )
  const localAccessLostListeners = new Set()
  const localSenderClosedListeners = new Set()
  const meta = await load('./services/native-workspace-meta-ipc.ts', {
    'electron-ipc-decorator': decoratorExports,
    '../ipc-service-deps': {
      getIpcServiceDeps: () => ({
        authService: { getCachedSessionIdentity: () => ({ userId: null, generation: 0 }) }
      })
    },
    '../product-window-ipc-service': service,
    '../../platform': {
      isLocalPlatform: () => true,
      nativeWorkspaceMetaEnabled: () => true,
      readLocalPlatformSnapshot: async () => ({
        userId: 'local:me',
        workspace: { workspaceId: 'lw_test' }
      })
    },
    '../../services/cli-service': {
      bundledNativeRepoHostLauncher: () => ({ command: process.execPath, args: [hostScript] })
    },
    '../../services/e2ee-account-runtime': {
      desktopE2eeHasWorkspaceIdentity: async () => false
    },
    '@lody/shared': shared,
    '@lody/shared/node/native-repo': {
      ...nativeRepo,
      nativeRepoDataDir: () => nativeDir,
      connectNativeRepo: (options) =>
        nativeRepo.connectNativeRepo({ ...options, dataDir: nativeDir })
    },
    '@lody/shared/node/native-roost-client': nativeRoostClient,
    '@lody/shared/node/native-roost-session': nativeRoostSession,
    '@lody/shared/node/native-workspace-meta': nativeMeta,
    '@lody/shared/node/native-conversation-search': nativeConversationSearch,
    '@lody/shared/node/native-flock-docs': nativeFlockDocs,
    '@lody/shared/node/native-docs': nativeDocs,
    '@lody/shared/node/native-shortcut-handoff': {
      ...shortcutHandoff,
      nativeShortcutHandoffDir: () => handoffDir
    },
    '@lody/shared/native-workspace-meta-ipc': nativeIpc,
    '@lody/shared/node/native-encrypted-workspace':
      await import('@lody/shared/node/native-encrypted-workspace'),
    '../../services/native-encrypted-access': {},
    '../../services/native-cloud-access': {},
    '../../services/native-session-read': await import('../services/native-session-read.ts'),
    '../../services/native-views': await import('../services/native-views.ts'),
    '../../services/native-encrypted-workspaces': {
      isNativeWorkspaceWiping: () => false,
      onNativeAccessLost: (listener) => {
        localAccessLostListeners.add(listener)
        return () => localAccessLostListeners.delete(listener)
      },
      onNativeSenderWorkspaceClosed: (listener) => {
        localSenderClosedListeners.add(listener)
        return () => localSenderClosedListeners.delete(listener)
      }
    }
  })
  const otherIpc = [
    ['app', 'AppIpc', { installNativeThemeWatch: () => {} }],
    ['auth', 'AuthIpc'],
    ['cli', 'CliIpc'],
    ['e2ee', 'E2eeIpc', { installE2eePowerLifecycle: () => {} }],
    ['image', 'ImageIpc'],
    ['local-projects', 'LocalProjectsIpc'],
    ['local-workspaces', 'LocalWorkspacesIpc'],
    ['loro', 'LoroIpc'],
    ['machine-rpc', 'MachineRpcIpc'],
    ['notifications', 'NotificationsIpc'],
    ['public-browser', 'PublicBrowserIpc'],
    ['session-control', 'SessionControlIpc'],
    ['storage-guard', 'StorageGuardIpc'],
    ['sync-logs', 'SyncLogsIpc'],
    ['terminal', 'TerminalIpc'],
    ['updater', 'UpdaterIpc'],
    ['workspace-bundle', 'WorkspaceBundleIpc']
  ]
  const legacyDir = join(fixtureDir, 'legacy')
  const localSnapshot = { userId: 'local:synthetic', workspace: { workspaceId: 'lw_test' } }
  const register = async (nativeWorkspaceMetaEnabled) => {
    const localPlatform = await load('./services/local-platform-ipc.ts', {
      'electron-ipc-decorator': decoratorExports,
      '../product-window-ipc-service': service,
      '../ipc-service-deps': { getIpcServiceDeps: () => ({}) },
      '../../app-server-cutover-switch': {
        initAppServerCutoverSwitch: () => ({
          enabled: false,
          source: 'default',
          modules: {
            workspaceMeta: false,
            roostSessions: false,
            todayBridge: false,
            e2eeRuntime: false
          }
        }),
        assertLegacyWorkspaceWriteBackSafe: async ({ directory, nativeMetaEnabled }) => {
          if (nativeMetaEnabled) return
          if ((await nativeRepo.readNativeMetaWriteBackMarker(directory)) !== null) {
            throw new Error('native_meta_write_back_pending')
          }
        }
      },
      '../../platform': {
        nativeWorkspaceMetaEnabled: () => nativeWorkspaceMetaEnabled,
        isLocalPlatform: () => true,
        readLocalPlatformSnapshot: async () => localSnapshot
      },
      '@lody/shared/node/installation-profile': { getLoroRepoStorageBaseDir: () => legacyDir },
      '@lody/shared/node/native-repo': nativeRepo
    })
    const registry = await load('./register-services.ts', {
      'electron-ipc-decorator': decoratorExports,
      '../platform': { nativeWorkspaceMetaEnabled: () => nativeWorkspaceMetaEnabled },
      '../services/e2ee-client-loss-probe': { registerClientLossProbe: () => {} },
      './ipc-service-deps': { setIpcServiceDeps: () => {} },
      './product-window-ipc-service': service,
      './services/native-workspace-meta-ipc': meta,
      './services/local-platform-ipc': localPlatform,
      ...registryProtocol,
      ...Object.fromEntries(
        otherIpc.map(([group, name, exports]) => [
          `./services/${group}-ipc`,
          {
            [name]: class {
              static groupName = group
            },
            ...exports
          }
        ])
      )
    })
    registry.registerIpcServices({})
  }
  const scope = { workspaceId: 'lw_test' }
  try {
    await register(false)
    assert.deepEqual(
      [...handlers.keys()].filter((key) => key.startsWith('nativeWorkspaceMeta.')),
      []
    )
    await assert.rejects(readText(join(nativeDir, 'engine.json')), { code: 'ENOENT' })
    const localBootstrap = handlers.get('localPlatform.getSnapshot')
    assert.deepEqual(await localBootstrap(primary), localSnapshot)
    await mkdir(legacyDir)
    const marker = nativeRepo.nativeMetaWriteBackMarker(legacyDir)
    await writeFile(marker, 'lw_test')
    await assert.rejects(localBootstrap(primary), /native_meta_write_back_pending/)
    await rm(marker)
    assert.deepEqual(await localBootstrap(primary), localSnapshot)
    const syncLogsDir = join(fixtureDir, 'sync-logs')
    await mkdir(syncLogsDir, { recursive: true })
    const syncLogExports = await load('./services/sync-logs-ipc.ts', {
      '../../app-language': { translateAppText: (key) => key },
      electron: {
        ...electron,
        dialog: {
          showSaveDialog: async () => ({
            canceled: false,
            filePath: join(fixtureDir, 'exported-sync-log.jsonl.zst')
          })
        }
      },
      'electron-ipc-decorator': decoratorExports,
      zod: await import('zod'),
      '@lody/shared/node/installation-profile': { getLodyDataDir: () => fixtureDir },
      '../../platform': { mainPlatformKind: 'local' },
      '../product-window-ipc-service': service,
      '../../services/sync-logs-export': await import('../services/sync-logs-export.ts')
    })
    new syncLogExports.SyncLogsIpc()
    await assert.rejects(handlers.get('syncLogs.listRecent')(unknown), /untrusted renderer/)
    await assert.rejects(
      handlers.get('syncLogs.exportLog')(primary, { date: '../2026-12-11' }),
      (error) => error?.name === 'ZodError'
    )
    assert.deepEqual(
      JSON.parse(JSON.stringify(await handlers.get('syncLogs.listRecent')(primary))),
      {
        logs: []
      }
    )

    await register(true)
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.available')(unknown, scope),
      /untrusted renderer/
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.open')(primary, {
        workspaceId: 'lw_foreign',
        observationId: '00000000-0000-4000-8000-000000000001'
      }),
      /scope_denied/
    )
    const first = '00000000-0000-4000-8000-000000000001'
    const second = '00000000-0000-4000-8000-000000000002'
    const primaryUpdates = []
    const auxiliaryUpdates = []
    primary.sender.on(nativeIpc.NATIVE_META_CHANNEL, (event) => primaryUpdates.push(event))
    auxiliary.sender.on(nativeIpc.NATIVE_META_CHANNEL, (event) => auxiliaryUpdates.push(event))
    const snapshot = await handlers.get('nativeWorkspaceMeta.open')(primary, {
      ...scope,
      observationId: first
    })
    assert.deepEqual(snapshot.docs, [])
    await handlers.get('nativeWorkspaceMeta.open')(auxiliary, { ...scope, observationId: second })
    const receipt = await handlers.get('nativeWorkspaceMeta.commit')(primary, {
      ...scope,
      command: { kind: 'upsert-doc', docId: 'session-a', patch: { title: 'Synthetic' } }
    })
    assert.equal(receipt.outcome, 'committed')
    const delivered = auxiliaryUpdates.at(-1)
    assert.equal(delivered.observationId, second)
    assert.equal(delivered.update.changes.revision, receipt.revision)
    assert.deepEqual(delivered.update.changes.docs[0].meta, { title: 'Synthetic' })
    primary.sender.emit(
      'did-start-navigation',
      { isSameDocument: true },
      'file:///app/out/renderer/index.html#local',
      true,
      true
    )
    const afterNavigation = await handlers.get('nativeWorkspaceMeta.commit')(auxiliary, {
      ...scope,
      command: { kind: 'upsert-doc', docId: 'session-a', patch: { title: 'After routing' } }
    })
    assert.equal(primaryUpdates.at(-1).update.changes.revision, afterNavigation.revision)
    primary.sender.emit('did-start-navigation', {}, 'file:///other', false, true)
    const seen = primaryUpdates.length
    await handlers.get('nativeWorkspaceMeta.commit')(auxiliary, {
      ...scope,
      command: { kind: 'delete-doc', docId: 'session-a' }
    })
    assert.equal(primaryUpdates.length, seen)
    assert.equal(auxiliaryUpdates.at(-1).update.changes.docs[0].deleted, true)
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.commit')(primary, {
        ...scope,
        command: { kind: 'upsert-doc', docId: 'x', patch: {}, extra: 1 }
      })
    )
    const catalogId = nativeIpc.nativeFlockDocIds('lw_test')[0]
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.openFlockDoc')(auxiliary, {
        ...scope,
        flockDocId: 'lw_foreign:mf:other',
        observationId: '00000000-0000-4000-8000-000000000003'
      }),
      /scope_denied/
    )
    const flockEvents = []
    auxiliary.sender.on(nativeIpc.NATIVE_FLOCK_CHANNEL, (event) => flockEvents.push(event))
    await handlers.get('nativeWorkspaceMeta.openFlockDoc')(auxiliary, {
      ...scope,
      flockDocId: catalogId,
      observationId: '00000000-0000-4000-8000-000000000004'
    })
    assert.equal(flockEvents[0].event.kind, 'snapshot')
    const bundle = {
      version: 0,
      entries: { '["mcpServer","a"]': { c: '1,0,renderer', d: { name: 'a' } } }
    }
    await handlers.get('nativeWorkspaceMeta.commitFlockDoc')(auxiliary, {
      ...scope,
      flockDocId: catalogId,
      payloads: [new TextEncoder().encode(JSON.stringify(bundle))]
    })
    while (!flockEvents.some((event) => event.event.kind === 'changes'))
      await new Promise((resolve) => setImmediate(resolve))
    const changed = flockEvents.find((event) => event.event.kind === 'changes').event.registers
    assert.deepEqual(changed[0].key, ['mcpServer', 'a'])
    assert.equal(changed[0].clockEncoded, '1,0,renderer')
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.openDoc')(auxiliary, {
        ...scope,
        docId: 'task-x',
        observationId: '00000000-0000-4000-8000-000000000005'
      })
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.openDoc')(auxiliary, {
        ...scope,
        docId: 'session-a',
        observationId: '00000000-0000-4000-8000-000000000008'
      })
    )
    const raw = new LoroDoc()
    raw.getList('history').push('forged')
    raw.commit()
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.commitDoc')(primary, {
        ...scope,
        docId: 'session-a',
        updates: [raw.export({ mode: 'update' })]
      })
    )
    const docEvents = []
    auxiliary.sender.on(nativeIpc.NATIVE_DOC_CHANNEL, (event) => docEvents.push(event))
    await handlers.get('nativeWorkspaceMeta.openDoc')(auxiliary, {
      ...scope,
      docId: 'preview-comment-a',
      observationId: '00000000-0000-4000-8000-000000000006'
    })
    assert.equal(docEvents[0].event.kind, 'snapshot')
    const authored = new LoroDoc()
    authored.getMap('meta').set('sessionId', 'a')
    authored.commit()
    await handlers.get('nativeWorkspaceMeta.commitDoc')(primary, {
      ...scope,
      docId: 'preview-comment-a',
      updates: [authored.export({ mode: 'update' })]
    })
    while (!docEvents.some((event) => event.event.kind === 'changes'))
      await new Promise((resolve) => setImmediate(resolve))
    const replica = new LoroDoc()
    replica.import(docEvents[0].event.file)
    const legacyInput = {
      ...scope,
      docId: 'preview-comment-legacy-state',
      source: 'renderer:test-window'
    }
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.needsLegacyDoc')(primary, legacyInput),
      true
    )
    const legacySeed = new LoroDoc()
    legacySeed.getMap('meta').set('from', 'legacy')
    legacySeed.commit()
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.importLegacyDoc')(primary, {
        ...legacyInput,
        snapshot: legacySeed.export({ mode: 'snapshot' }),
        version: Object.fromEntries(legacySeed.oplogVersion().toJSON())
      }),
      'imported'
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.needsLegacyDoc')(primary, legacyInput),
      false
    )
    for (const event of docEvents.filter((e) => e.event.kind === 'changes'))
      for (const update of event.event.updates) replica.import(update)
    assert.deepEqual(replica.getMap('meta').toJSON(), { sessionId: 'a' })
    const version = Object.fromEntries(replica.oplogVersion().toJSON())
    const later = new LoroDoc()
    later.import(replica.export({ mode: 'snapshot' }))
    later.getMap('meta').set('sessionId', 'b')
    later.commit()
    await handlers.get('nativeWorkspaceMeta.commitDoc')(primary, {
      ...scope,
      docId: 'preview-comment-a',
      updates: [later.export({ mode: 'update', from: replica.oplogVersion() })]
    })
    const reopened = []
    auxiliary.sender.on(nativeIpc.NATIVE_DOC_CHANNEL, (event) => {
      if (event.observationId === '00000000-0000-4000-8000-000000000007') reopened.push(event.event)
    })
    await handlers.get('nativeWorkspaceMeta.openDoc')(auxiliary, {
      ...scope,
      docId: 'preview-comment-a',
      observationId: '00000000-0000-4000-8000-000000000007',
      since: version
    })
    assert.equal(reopened[0].kind, 'snapshot')
    assert.equal(reopened[0].delta, true)
    assert.ok(reopened[0].file.byteLength < later.export({ mode: 'snapshot' }).byteLength)
    replica.import(reopened[0].file)
    assert.deepEqual(replica.getMap('meta').toJSON(), { sessionId: 'b' })
    const ledger = 'shortcut-local:lw_test:local%3Ame'
    const rows = {
      version: 0,
      entries: { '["shortcut","sc-1"]': { c: '1,0,renderer', d: { slug: 'review' } } }
    }
    await handlers.get('nativeWorkspaceMeta.commitFlockDoc')(primary, {
      ...scope,
      flockDocId: ledger,
      payloads: [new TextEncoder().encode(JSON.stringify(rows))]
    })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.commitFlockDoc')(primary, {
        ...scope,
        flockDocId: 'shortcut-local:lw_test:local%3Aother',
        payloads: [new TextEncoder().encode(JSON.stringify(rows))]
      }),
      /scope_denied/
    )
    const body = new LoroDoc()
    body.getMap('revisions').set('rev-1', { parents: [] })
    body.commit()
    await handlers.get('nativeWorkspaceMeta.commitDoc')(primary, {
      ...scope,
      docId: 'lw_test:shortcut:sc-1',
      updates: [body.export({ mode: 'update' })]
    })
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.syncShortcutRoom')(primary, {
        ...scope,
        room: { kind: 'loro_doc', id: 'lw_test:shortcut:sc-1' }
      }),
      false
    )
    const daemon = await nativeRepo.connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
      dataDir: nativeDir
    })
    try {
      assert.deepEqual(
        await shortcutHandoff.writeNativeShortcutHandoffs(daemon.client, 'lw_test', handoffDir),
        ['local:me']
      )
    } finally {
      await daemon.close()
    }
    const handoff = await handlers.get('nativeWorkspaceMeta.readShortcutHandoff')(auxiliary, scope)
    assert.deepEqual(
      handoff.flocks.map((room) => room.id),
      [ledger]
    )
    assert.deepEqual(
      handoff.docs.map((doc) => doc.id),
      ['lw_test:shortcut:sc-1']
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.ackShortcutHandoff')(auxiliary, {
        ...scope,
        digest: '0'.repeat(64)
      }),
      false
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.ackShortcutHandoff')(auxiliary, {
        ...scope,
        digest: handoff.digest
      }),
      true
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.readShortcutHandoff')(primary, scope),
      null
    )
    assert.equal(await handlers.get('nativeWorkspaceMeta.ownsTodayPages')(primary, scope), true)
    const todayEvents = []
    auxiliary.sender.on(nativeIpc.NATIVE_DOC_CHANNEL, (event) => {
      if (event.observationId === '00000000-0000-4000-8000-00000000000d') todayEvents.push(event)
    })
    const todayPage = new LoroDoc()
    todayPage.getTree('outline').createNode()
    todayPage.commit()
    await handlers.get('nativeWorkspaceMeta.commitDoc')(primary, {
      ...scope,
      docId: 'today-local%3Ame-2026-12-05',
      updates: [todayPage.export({ mode: 'update' })]
    })
    await handlers.get('nativeWorkspaceMeta.openDoc')(auxiliary, {
      ...scope,
      docId: 'today-local%3Ame-2026-12-05',
      observationId: '00000000-0000-4000-8000-00000000000d'
    })
    const opened = new LoroDoc()
    opened.import(todayEvents[0].event.file)
    assert.equal(opened.getTree('outline').getNodes().length, 1)
    const fileIndexId = 'lw_test:fi:s1'
    for (const method of ['openFlockDoc', 'commitFlockDoc'])
      await assert.rejects(
        handlers.get(`nativeWorkspaceMeta.${method}`)(primary, {
          ...scope,
          flockDocId: fileIndexId,
          ...(method === 'openFlockDoc'
            ? { observationId: '00000000-0000-4000-8000-00000000000a' }
            : { payloads: [new Uint8Array([0x7b, 0x7d])] })
        }),
        /scope_denied/
      )
    const writer = await nativeRepo.connectNativeRepo({
      launcher: () => ({ command: process.execPath, args: [hostScript] }),
      dataDir: nativeDir
    })
    const fileIndexEvents = []
    auxiliary.sender.on(nativeIpc.NATIVE_FILE_INDEX_CHANNEL, (event) => fileIndexEvents.push(event))
    try {
      const room = { kind: 'flock', id: fileIndexId }
      await writer.client.createRoom('lw_test', room, 'plaintext')
      await writer.client.flockBatch('lw_test', room, [
        { op: 'put', key: ['src/a.ts'], value: true }
      ])
      await handlers.get('nativeWorkspaceMeta.observeFileIndex')(auxiliary, {
        ...scope,
        flockDocId: fileIndexId,
        observationId: '00000000-0000-4000-8000-00000000000b'
      })
      assert.deepEqual(JSON.parse(JSON.stringify(fileIndexEvents[0].event)), {
        kind: 'snapshot',
        entries: [{ key: ['src/a.ts'], value: true, deleted: false }]
      })
      await writer.client.flockBatch('lw_test', room, [{ op: 'delete', key: ['src/a.ts'] }])
      while (!fileIndexEvents.some((event) => event.event.kind === 'changes'))
        await new Promise((resolve) => setImmediate(resolve))
      assert.equal(
        fileIndexEvents.find((event) => event.event.kind === 'changes').event.entries[0].deleted,
        true
      )
    } finally {
      await writer.close()
    }
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.observeFileIndex')(auxiliary, {
        ...scope,
        flockDocId: 'lw_foreign:fi:s1',
        observationId: '00000000-0000-4000-8000-00000000000c'
      }),
      /scope_denied/
    )
    const remote = { ...scope, docId: 'session-remote' }
    const pathEvents = []
    auxiliary.sender.on(nativeIpc.NATIVE_DOC_PATHS_CHANNEL, (event) => pathEvents.push(event))
    await handlers.get('nativeWorkspaceMeta.observeDocPaths')(auxiliary, {
      ...remote,
      observationId: '00000000-0000-4000-8000-000000000008'
    })
    const queued = { task: 'next', userId: 'local:me', timestamp: 't' }
    const { roomTxId } = await handlers.get('nativeWorkspaceMeta.readDocPath')(primary, {
      ...remote,
      path: ['mq']
    })
    await handlers.get('nativeWorkspaceMeta.applyDocPatch')(primary, {
      ...remote,
      ops: [
        { op: 'arr_splice', path: ['mq'], at: 0, del: 0, items: [queued] },
        { op: 'set', path: ['humanInputReceipts', 'u-1'], value: { userId: 'local:me' } }
      ],
      precondition: { mode: 'rebase', base_room_tx_id: roomTxId }
    })
    while (!pathEvents.some((e) => e.event.kind === 'changes'))
      await new Promise((resolve) => setImmediate(resolve))
    assert.ok(
      pathEvents.some(
        (e) => e.event.kind === 'changes' && e.event.changes.some((c) => c.path[0] === 'mq')
      )
    )
    const mq = await handlers.get('nativeWorkspaceMeta.readDocPath')(auxiliary, {
      ...remote,
      path: ['mq']
    })
    assert.equal(mq.value.length, 1)
    assert.equal(mq.value[0].task, 'next')
    assert.equal(typeof mq.value[0].$cid, 'string')
    for (const ops of [
      [{ op: 'set', path: ['humanInputReceipts', 'u-2'], value: { userId: 'local:other' } }],
      [{ op: 'unset', path: ['humanInputReceipts', 'u-1'] }],
      [{ op: 'set', path: ['session', 'title'], value: 'x' }]
    ])
      await assert.rejects(
        handlers.get('nativeWorkspaceMeta.applyDocPatch')(primary, {
          ...remote,
          ops,
          precondition: { mode: 'rebase', base_room_tx_id: roomTxId }
        }),
        /native_doc_patch_denied/
      )
    const page = await handlers.get('nativeWorkspaceMeta.readDocListFields')(primary, {
      ...remote,
      start: 0,
      fields: [{ path: ['id'] }]
    })
    assert.equal(page.len, 0)
    // Conversation search IPC boundary: rejects extra room/index params, exposes no engine room id
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.searchConversations')(primary, {
        ...scope,
        query: 'hello',
        rooms: ['session-other']
      })
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.searchConversations')(primary, {
        workspaceId: 'lw_foreign',
        query: 'hello'
      }),
      /scope_denied/
    )
    const searchStatus = await handlers.get('nativeWorkspaceMeta.conversationSearchStatus')(
      primary,
      scope
    )
    assert.equal(searchStatus.enabled, true)
    const searchRes = await handlers.get('nativeWorkspaceMeta.searchConversations')(primary, {
      ...scope,
      query: 'hello',
      order: 'recent'
    })
    assert.deepEqual(searchRes.groups, [])
    assert.equal(
      (
        await handlers.get('nativeWorkspaceMeta.setConversationSearchEnabled')(primary, {
          enabled: false
        })
      ).enabled,
      false
    )
    assert.equal(
      (await handlers.get('nativeWorkspaceMeta.getConversationSearchEnabled')(primary)).enabled,
      false
    )
    assert.equal(
      (
        await handlers.get('nativeWorkspaceMeta.setConversationSearchEnabled')(primary, {
          enabled: true
        })
      ).enabled,
      true
    )
    for (const listener of localAccessLostListeners) listener('lw_test')
    assert.equal(await handlers.get('nativeWorkspaceMeta.roostSupported')(primary, scope), true)
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(primary, {
        ...scope,
        sessionId: 'missing-roost',
        direction: 'latest',
        limit: 10
      }),
      /native_roost_session_mismatch/
    )
    for (const badSessionId of ['bad:colon', 'comment-legacy', 'bad\0nul']) {
      await assert.rejects(
        handlers.get('nativeWorkspaceMeta.roostReadPage')(primary, {
          ...scope,
          sessionId: badSessionId,
          direction: 'latest',
          limit: 10
        })
      )
    }
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"id":"x"}')
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(primary, {
        ...scope,
        sessionId: 'roost-1',
        entry: protoPayload
      }),
      (error) => error?.name === 'ZodError'
    )
    const circularPayload = { id: 'circular' }
    circularPayload.self = circularPayload
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(primary, {
        ...scope,
        sessionId: 'roost-1',
        entry: circularPayload
      }),
      (error) => error?.name === 'ZodError' && /not serializable/.test(error.message)
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(primary, {
        ...scope,
        sessionId: 'roost-1',
        entry: { id: 'oversized', pad: 'x'.repeat(4 * 1024 * 1024 + 64) }
      }),
      (error) => error?.name === 'ZodError'
    )
    const roostMetaReceipt = await handlers.get('nativeWorkspaceMeta.commit')(primary, {
      ...scope,
      command: {
        kind: 'upsert-doc',
        docId: 'session-roost-1',
        patch: { id: 'roost-1', historyBackend: 'roost', machineId: 'm-local' }
      }
    })
    assert.equal(roostMetaReceipt.outcome, 'committed')
    const roostEvents = []
    auxiliary.sender.on(nativeIpc.NATIVE_ROOST_CHANNEL, (event) => roostEvents.push(event))
    const staleObsId = '00000000-0000-4000-8000-0000000000e1'
    await handlers.get('nativeWorkspaceMeta.roostObserve')(auxiliary, {
      ...scope,
      sessionId: 'roost-1',
      observationId: staleObsId
    })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(primary, {
        ...scope,
        sessionId: 'roost-1',
        entry: {
          id: 'ru-forged',
          role: 'user',
          userId: 'local:other',
          timestamp: '2026-12-09T00:00:00.000Z',
          items: [{ type: 'text', text: 'forged' }]
        }
      }),
      /native_roost_user_id_mismatch/
    )
    const roostUserTurn = {
      id: 'ru-1',
      role: 'user',
      userId: 'local:me',
      timestamp: '2026-12-09T00:00:00.000Z',
      items: [{ type: 'text', text: 'hello native roost' }]
    }
    const accepted = await handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(primary, {
      ...scope,
      sessionId: 'roost-1',
      entry: roostUserTurn
    })
    assert.deepEqual(accepted, { turnId: 'ru-1', active: true })
    while (roostEvents.length === 0) await new Promise((resolve) => setImmediate(resolve))
    assert.equal(roostEvents[0].observationId, staleObsId)
    assert.equal(roostEvents[0].change.kind, 'structure')
    const roostPage = await handlers.get('nativeWorkspaceMeta.roostReadPage')(auxiliary, {
      ...scope,
      sessionId: 'roost-1',
      direction: 'latest',
      limit: 10
    })
    assert.equal(roostPage.rows.length, 1)
    assert.equal(roostPage.rows[0].turnId, 'ru-1')
    const roostTurns = await handlers.get('nativeWorkspaceMeta.roostReadTurns')(auxiliary, {
      ...scope,
      sessionId: 'roost-1',
      turnIds: ['ru-1', 'ru-missing']
    })
    assert.equal(roostTurns[0].state, 'ready')
    assert.equal(roostTurns[1].state, 'missing')
    assert.equal(
      (
        await handlers.get('nativeWorkspaceMeta.roostReadSnapshot')(auxiliary, {
          ...scope,
          sessionId: 'roost-1'
        })
      ).length,
      1
    )
    assert.equal(
      (
        await handlers.get('nativeWorkspaceMeta.roostReadMetadata')(auxiliary, {
          ...scope,
          sessionId: 'roost-1'
        })
      ).length,
      1
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostCount')(auxiliary, {
        ...scope,
        sessionId: 'roost-1'
      }),
      1
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostCompareTurnOrder')(auxiliary, {
        ...scope,
        sessionId: 'roost-1',
        leftTurnId: 'ru-1',
        rightTurnId: 'ru-1'
      }),
      0
    )
    const turnOutput = await handlers.get('nativeWorkspaceMeta.roostReadTurnOutput')(auxiliary, {
      ...scope,
      sessionId: 'roost-1',
      userTurnId: 'ru-1'
    })
    assert.equal(turnOutput.length, 1)
    assert.equal(turnOutput[0].id, 'ru-1')
    assert.deepEqual(
      await handlers.get('nativeWorkspaceMeta.roostLookupUserTurn')(primary, {
        ...scope,
        sessionId: 'roost-1',
        entry: roostUserTurn
      }),
      { status: 'accepted', turnId: 'ru-1', active: true }
    )
    await handlers.get('nativeWorkspaceMeta.roostReplaceTurn')(primary, {
      ...scope,
      sessionId: 'roost-1',
      turnId: 'ru-1',
      turn: { ...roostUserTurn, items: [{ type: 'text', text: 'edited native roost' }] }
    })
    const replacedRead = await handlers.get('nativeWorkspaceMeta.roostReadTurns')(auxiliary, {
      ...scope,
      sessionId: 'roost-1',
      turnIds: ['ru-1']
    })
    assert.equal(replacedRead[0].state, 'ready')
    assert.equal(replacedRead[0].turn.items[0].text, 'edited native roost')
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostRespondPermission')(primary, {
        ...scope,
        sessionId: 'roost-1',
        requestId: 'req-missing',
        outcome: { outcome: 'cancelled' }
      }),
      false
    )
    assert.deepEqual(
      await handlers.get('nativeWorkspaceMeta.roostApplyHistoryAction')(primary, {
        ...scope,
        sessionId: 'roost-1',
        action: {
          kind: 'bot-action-resolved',
          turnId: 'missing-turn',
          bubbleId: 'b-1',
          actionId: 'a-1',
          resolution: { status: 'executed', summary: 'ok', resolvedAt: 1 }
        }
      }),
      { matched: false }
    )
    assert.deepEqual(
      await handlers.get('nativeWorkspaceMeta.roostSyncState')(auxiliary, {
        ...scope,
        sessionId: 'roost-1'
      }),
      { source: 'streams', phase: 'ready' }
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostSync')(auxiliary, {
        ...scope,
        sessionId: 'roost-1'
      }),
      true
    )
    const bucketWindow = window()
    const bucketObsIds = []
    for (let i = 0; i < 64; i += 1) {
      const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`
      bucketObsIds.push(id)
      await handlers.get('nativeWorkspaceMeta.roostObserve')(bucketWindow, {
        ...scope,
        sessionId: 'roost-1',
        observationId: id
      })
    }
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostObserve')(bucketWindow, {
        ...scope,
        sessionId: 'roost-1',
        observationId: '00000000-0000-4000-8000-000000009999'
      }),
      { message: 'native_meta_view_denied' }
    )
    for (const id of bucketObsIds) {
      await handlers.get('nativeWorkspaceMeta.release')(bucketWindow, { observationId: id })
    }
    const throwingRoostWin = window()
    throwingRoostWin.sender.send = () => {
      throw new Error('roost sender disposed')
    }
    await handlers.get('nativeWorkspaceMeta.roostObserve')(throwingRoostWin, {
      ...scope,
      sessionId: 'roost-1',
      observationId: '00000000-0000-4000-8000-0000000000ef'
    })
    for (const listener of localAccessLostListeners) listener('lw_test')
    const freshObsId = '00000000-0000-4000-8000-0000000000e2'
    assert.ok(
      roostEvents.some((event) => event.observationId === staleObsId && event.invalidated === true)
    )
    const staleCountBefore = roostEvents.filter(
      (event) => event.observationId === staleObsId
    ).length
    await handlers.get('nativeWorkspaceMeta.roostObserve')(auxiliary, {
      ...scope,
      sessionId: 'roost-1',
      observationId: freshObsId
    })
    await handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(primary, {
      ...scope,
      sessionId: 'roost-1',
      entry: {
        id: 'ru-2',
        role: 'user',
        userId: 'local:me',
        timestamp: '2026-12-09T00:00:01.000Z',
        items: [{ type: 'text', text: 'after access loss' }]
      }
    })
    while (!roostEvents.some((event) => event.observationId === freshObsId)) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(
      roostEvents.filter((event) => event.observationId === staleObsId).length,
      staleCountBefore
    )
    for (const listener of localSenderClosedListeners) listener(auxiliary.sender.id, 'lw_test')
    assert.ok(
      roostEvents.some((event) => event.observationId === freshObsId && event.invalidated === true)
    )
    await handlers.get('nativeWorkspaceMeta.release')(auxiliary, { observationId: freshObsId })
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostCount')(primary, {
        ...scope,
        sessionId: 'roost-1'
      }),
      2
    )
  } finally {
    const raw = await readText(join(nativeDir, 'engine.json'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (raw) {
      const connection = await nativeRepo.connectNativeRepo({
        dataDir: nativeDir,
        launcher: () => {}
      })
      await connection.close()
      const { pid } = JSON.parse(raw)
      process.kill(pid, 'SIGTERM')
      while (
        (() => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        })()
      )
        await new Promise((resolve) => setImmediate(resolve))
    }
    await rm(fixtureDir, { recursive: true, force: true })
  }
  let recovered = false
  let reported = false
  class RecoveryIpc extends service.ProductWindowIpcService {
    static groupName = 'app'
    constructor() {
      super()
      this.registerMethod('requestRendererReload', () => {
        recovered = true
      })
      this.registerMethod('reportRendererFatalError', () => {
        reported = true
      })
      this.registerMethod('openLocalPath', () => {
        throw new Error('privileged handler reached')
      })
    }
  }
  new RecoveryIpc()
  const recovery = window()
  recovery.senderFrame.url = 'file:///app/out/renderer/recovery.html'
  await handlers.get('app.requestRendererReload')(recovery)
  await handlers.get('app.reportRendererFatalError')(recovery)
  assert.equal(recovered, true)
  assert.equal(reported, true)
  await assert.rejects(handlers.get('app.openLocalPath')(recovery), /untrusted renderer/)
  await assert.rejects(handlers.get('cli.terminate')(recovery), /untrusted renderer/)
  for (const url of [
    'file:///foreign/out/renderer/recovery.html',
    'https://example.com/out/renderer/recovery.html'
  ]) {
    const foreign = window()
    foreign.senderFrame.url = url
    await assert.rejects(handlers.get('app.requestRendererReload')(foreign), /untrusted renderer/)
  }
  await assert.rejects(
    handlers.get('app.requestRendererReload')({
      ...recovery,
      senderFrame: { url: recovery.senderFrame.url }
    }),
    /untrusted renderer/
  )
  productWindows.delete(windows.get(recovery.sender))
  await assert.rejects(handlers.get('app.reportRendererFatalError')(recovery), /untrusted renderer/)
  const devGuard = await load(
    './assert-sender.ts',
    {
      electron,
      '../window-state': { productWindows },
      './product-renderer-url': { isTrustedProductRendererUrl },
      '../../preload/ipc-invoke-policy': { isNextIpcInvokeChannel }
    },
    { ELECTRON_RENDERER_URL: 'http://localhost:5173' }
  )
  const devRecovery = window()
  devRecovery.senderFrame.url = 'http://localhost:5173/recovery.html'
  devGuard.assertProductWindowSender(devRecovery, 'app.requestRendererReload')
  devGuard.assertProductWindowSender(devRecovery, 'app.reportRendererFatalError')
  assert.throws(
    () => devGuard.assertProductWindowSender(devRecovery, 'cli.terminate'),
    /untrusted renderer/
  )
  const windowsGuard = await load(
    './assert-sender.ts',
    {
      electron,
      '../window-state': { productWindows },
      './product-renderer-url': { isTrustedProductRendererUrl },
      '../../preload/ipc-invoke-policy': { isNextIpcInvokeChannel }
    },
    {},
    'win32',
    'c:\\x\\out\\main'
  )
  const windowsProduct = window()
  windowsProduct.senderFrame.url = 'file:///C:/x/out/renderer/index.html'
  windowsGuard.assertProductWindowSender(windowsProduct)
  assert.throws(
    () =>
      windowsGuard.assertProductWindowSender({
        ...windowsProduct,
        senderFrame: { url: windowsProduct.senderFrame.url }
      }),
    /untrusted renderer/
  )
  productWindows.delete(windows.get(windowsProduct.sender))
  assert.throws(() => windowsGuard.assertProductWindowSender(windowsProduct), /untrusted renderer/)
})

void test('preload exposes only the filtered IPC bridge, the dropped-file path bridge, and no raw Electron process environment', async () => {
  const { readFile } = await import('node:fs/promises')
  const { runInNewContext } = await import('node:vm')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const ts = require('typescript')
  const shared = await import('@lody/shared/electron-ipc')
  const policy = await import('../../preload/ipc-invoke-policy.ts')
  for (const [contextIsolated, nativeEnabled, cloud = false, next = false] of [
    [true, false, false, true],
    [true, false, true, true],
    [true, false, true],
    [true, false],
    [true, true],
    [false, false],
    [false, true]
  ]) {
    const exposed = {}
    const transmitted = []
    const pushListeners = new Map()
    let click
    let selection = 'ab'.repeat(32)
    if (next)
      exposed.addEventListener = (event, fn) => {
        if (event === 'click') click = fn
      }
    const electron = {
      contextBridge: {
        exposeInMainWorld: (key, value) => {
          exposed[key] = value
        }
      },
      ipcRenderer: {
        on(channel, handler) {
          if (!pushListeners.has(channel)) pushListeners.set(channel, new Set())
          pushListeners.get(channel).add(handler)
        },
        removeListener(channel, handler) {
          pushListeners.get(channel)?.delete(handler)
        },
        invoke: async (channel) => {
          transmitted.push(channel)
          if (channel === 'localProjects.chooseNextDirectory') return selection
          return 'state'
        },
        send: (channel) => {
          transmitted.push(channel)
        }
      },
      webUtils: {
        getPathForFile: (file) => `/synthetic/${file.name}`
      }
    }
    const load = async (file, deps) => {
      const exports = {}
      runInNewContext(
        ts.transpileModule(
          (await readFile(new URL(file, import.meta.url), 'utf8')).replaceAll(
            'import.meta.env.VITE_LODY_PLATFORM',
            JSON.stringify(cloud ? 'cloud' : 'local')
          ),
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
          __LODY_NEXT_BUILD__: next,
          __LODY_NEXT_CLOUD_BUILD__: next && cloud,
          window: exposed,
          console,
          process: {
            contextIsolated,
            platform: 'darwin',
            arch: 'arm64',
            versions: {},
            env: { SYNTHETIC_SECRET: 'must-stay-in-preload' },
            argv: [
              ...(nativeEnabled ? [shared.NATIVE_WORKSPACE_META_IPC_ARGUMENT] : []),
              '--lody-cloud-endpoints=' +
                encodeURIComponent(JSON.stringify({ VITE_SERVER_URL: 'https://localhost:4040' }))
            ],
            getSystemVersion: () => 'synthetic'
          },
          require: (id) => {
            if (!Object.hasOwn(deps, id)) throw new Error(`Unexpected preload dependency: ${id}`)
            return deps[id]
          }
        }
      )
      return exports
    }
    const wire = await import('@lody/shared/app-server-wire')
    const preloadBridge = await load('../../preload/app-server-bridge.ts', {
      '@lody/shared/app-server-wire': wire
    })
    const bridge = await load('../../preload/ipc-bridge.ts', {
      electron,
      '@lody/shared/electron-ipc': shared,
      './ipc-invoke-policy': policy,
      './app-server-bridge': preloadBridge
    })
    await load('../../preload/index.ts', {
      electron,
      './ipc-bridge': bridge,
      '@better-auth/electron/preload': { setupRenderer() {} },
      '@electron-toolkit/preload': {
        electronAPI: {
          ipcRenderer: electron.ipcRenderer,
          process: { env: { SYNTHETIC_SECRET: 'must-stay-in-preload' } }
        }
      },
      'node:os': { homedir: () => '/synthetic', hostname: () => 'synthetic' },
      '../system-language-argument': { readPreferredSystemLanguagesArgument: () => ['en'] },
      './boot-profiler': {},
      '@lody/shared/electron-ipc': shared
    })
    assert.equal(
      exposed.__LODY_CLOUD_ENDPOINTS__?.VITE_SERVER_URL,
      cloud ? 'https://localhost:4040' : undefined
    )
    assert.equal(exposed.electron, undefined)
    assert.equal(exposed.process, undefined)
    assert.equal(exposed.__LODY_ELECTRON__, true)
    assert.deepEqual(Object.keys(exposed.__LODY_WEB_UTILS__), ['getPathForFile'])
    assert.equal(
      exposed.__LODY_WEB_UTILS__.getPathForFile({ name: 'dropped.txt' }),
      '/synthetic/dropped.txt'
    )
    await assert.rejects(exposed.ipc.invoke('arbitrary.channel'), /Blocked IPC invoke/)
    assert.throws(() => exposed.ipc.send('arbitrary.channel'), /Blocked IPC send/)
    assert.equal(exposed.ipc.nativeWorkspaceMeta, next ? false : nativeEnabled)
    const chooser = 'localProjects.chooseNextDirectory'
    if (next) {
      for (const blocked of [
        'cli.getState',
        'auth.getSession',
        'auth.convexToken',
        'auth.signInWithDevEmailPassword',
        'e2ee.seal'
      ]) {
        await assert.rejects(exposed.ipc.invoke(blocked), /Blocked IPC invoke/)
      }
      assert.throws(
        () => exposed.ipc.send(shared.IPC_SEND_CHANNELS.loroSend, {}),
        /Blocked IPC send/
      )
      assert.throws(
        () => exposed.ipc.send(shared.IPC_SEND_CHANNELS.loroSubscribe),
        /Blocked IPC send/
      )
      assert.throws(
        () => exposed.ipc.on(shared.IPC_PUSH_CHANNELS.appDeepLink, () => {}),
        /Blocked IPC on/
      )
      assert.throws(() => exposed.ipc.on('nativeWorkspaceMeta.roost', () => {}), /Blocked IPC on/)
      assert.equal(await exposed.ipc.invoke('app.notifyRendererMounted'), 'state')
      assert.equal(await exposed.ipc.invoke('app.openWindow'), 'state')
      const visibility = shared.IPC_PUSH_CHANNELS.appWindowVisible
      const sessionTarget = shared.IPC_PUSH_CHANNELS.appNextSessionTarget
      const visibleStates = []
      const emitVisibility = (payload) => {
        for (const handler of pushListeners.get(visibility) ?? []) handler({}, payload)
      }
      emitVisibility({ revision: 2, visible: false, extra: 'discard' })
      const stopVisibility = exposed.ipc.on(visibility, (value) => visibleStates.push(value))
      assert.deepEqual(structuredClone(visibleStates), [{ revision: 2, visible: false }])
      emitVisibility({ revision: 1, visible: true })
      emitVisibility({ revision: 3, visible: 'yes' })
      emitVisibility({ revision: 3, visible: true, extra: 'discard' })
      stopVisibility()
      emitVisibility({ revision: 4, visible: false })
      assert.deepEqual(structuredClone(visibleStates), [
        { revision: 2, visible: false },
        { revision: 3, visible: true }
      ])
      if (cloud) {
        assert.equal(pushListeners.get(sessionTarget)?.size ?? 0, 0)
        assert.throws(() => exposed.ipc.on(sessionTarget, () => {}), /Blocked IPC on/)
        for (const allowed of [
          'auth.startLogin',
          'auth.cancelLogin',
          'auth.signOut',
          'auth.getLoginState'
        ]) {
          assert.equal(await exposed.ipc.invoke(allowed), 'state')
        }
        const received = []
        const stop = exposed.ipc.on(shared.IPC_PUSH_CHANNELS.authLoginState, (payload) => {
          received.push(payload)
        })
        const loginHandlers = [
          ...(pushListeners.get(shared.IPC_PUSH_CHANNELS.authLoginState) ?? [])
        ]
        assert.equal(loginHandlers.length, 1)
        const emitLogin = (payload) => {
          for (const handler of pushListeners.get(shared.IPC_PUSH_CHANNELS.authLoginState) ?? []) {
            handler({}, payload)
          }
        }
        emitLogin({
          revision: 3,
          attemptId: 'att-secret',
          phase: 'authenticated',
          session: { token: 'bearer-secret', user: { id: 'u1' } },
          error: null,
          errorDetail: 'https://internal.example/callback?code=secret',
          extra: 'must-drop'
        })
        emitLogin({
          revision: 4,
          phase: 'error',
          error: 'raw-token-error-detail',
          errorDetail: 'stack-secret'
        })
        emitLogin(null)
        emitLogin({ revision: -1, phase: 'idle', error: null })
        emitLogin({ revision: 5, phase: 'bogus', error: null })
        emitLogin({ revision: 6, phase: 'error', error: 'exchange_timeout' })
        // The preload executes in a separate VM context. Electron clones this event.
        assert.deepEqual(structuredClone(received), [
          { revision: 3, phase: 'authenticated', error: null },
          { revision: 4, phase: 'error', error: 'exchange_failed' },
          { revision: 6, phase: 'error', error: 'exchange_timeout' }
        ])
        for (const item of received) {
          assert.deepEqual(Object.keys(item).sort(), ['error', 'phase', 'revision'])
        }
        stop()
        assert.equal(pushListeners.get(shared.IPC_PUSH_CHANNELS.authLoginState)?.size ?? 0, 0)
        emitLogin({ revision: 7, phase: 'idle', error: null })
        assert.equal(received.length, 3)
        await assert.rejects(exposed.ipc.invoke('app.openExternalUrl'), /Blocked IPC invoke/)
        await assert.rejects(exposed.ipc.invoke('app.setWindowBadge'), /Blocked IPC invoke/)
        await assert.rejects(exposed.ipc.invoke(chooser), /Blocked IPC invoke/)
        assert.equal(click, undefined)
        assert.deepEqual(transmitted, [
          'app.notifyRendererMounted',
          'app.openWindow',
          'auth.startLogin',
          'auth.cancelLogin',
          'auth.signOut',
          'auth.getLoginState'
        ])
        continue
      }
      assert.throws(
        () => exposed.ipc.on(shared.IPC_PUSH_CHANNELS.authLoginState, () => {}),
        /Blocked IPC on/
      )
      const receivedTargets = []
      const emitTarget = (payload) => {
        for (const handler of pushListeners.get(sessionTarget) ?? []) handler({}, payload)
      }
      emitTarget('lody://workspace/ws-1/sessions/s-1')
      emitTarget({ workspaceId: 'ws_1', sessionId: 's-1', extra: 'drop' })
      emitTarget({ sessionId: 's-1' })
      emitTarget({ workspaceId: 'ws/1', sessionId: 's-1' })
      emitTarget({ workspaceId: 'w'.repeat(129), sessionId: 's-1' })
      emitTarget({ workspaceId: null, sessionId: 's-中文' })
      emitTarget({ workspaceId: 'ws_1', sessionId: 's-1' })
      emitTarget({ workspaceId: null, sessionId: 's_2' })
      emitTarget({ workspaceId: 'ws_2', sessionId: 's-bad', url: 'https://example.invalid' })
      const stopTarget = exposed.ipc.on(sessionTarget, (value) => receivedTargets.push(value))
      assert.deepEqual(structuredClone(receivedTargets), [{ workspaceId: null, sessionId: 's_2' }])
      const secondTargets = []
      const stopSecond = exposed.ipc.on(sessionTarget, (value) => secondTargets.push(value))
      assert.deepEqual(structuredClone(secondTargets), [])
      emitTarget({ workspaceId: 'ws_3', sessionId: 's-3' })
      assert.deepEqual(structuredClone(receivedTargets), [
        { workspaceId: null, sessionId: 's_2' },
        { workspaceId: 'ws_3', sessionId: 's-3' }
      ])
      assert.deepEqual(structuredClone(secondTargets), [{ workspaceId: 'ws_3', sessionId: 's-3' }])
      stopTarget()
      stopSecond()
      const thirdTargets = []
      const stopThird = exposed.ipc.on(sessionTarget, (value) => thirdTargets.push(value))
      assert.deepEqual(structuredClone(thirdTargets), [])
      stopThird()
      emitTarget({ workspaceId: 'ws_4', sessionId: 's-4' })
      const fourthTargets = []
      const stopFourth = exposed.ipc.on(sessionTarget, (value) => fourthTargets.push(value))
      assert.deepEqual(structuredClone(fourthTargets), [{ workspaceId: 'ws_4', sessionId: 's-4' }])
      stopFourth()
      assert.equal(await exposed.ipc.invoke('app.openExternalUrl'), 'state')
      assert.equal(await exposed.ipc.invoke('app.setWindowBadge'), 'state')
      for (const blocked of [
        'auth.startLogin',
        'auth.cancelLogin',
        'auth.signOut',
        'auth.getLoginState'
      ]) {
        await assert.rejects(exposed.ipc.invoke(blocked), /Blocked IPC invoke/)
      }
      await assert.rejects(exposed.ipc.invoke(chooser), /project_selection_unavailable/)
      const key = { isTrusted: true, button: 0, eventPhase: 3, detail: 0 }
      click({ ...key, isTrusted: false })
      await assert.rejects(exposed.ipc.invoke(chooser), /project_selection_unavailable/)
      click({ ...key, eventPhase: 0 })
      await assert.rejects(exposed.ipc.invoke(chooser), /project_selection_unavailable/)
      click(key)
      await assert.rejects(exposed.ipc.invoke(chooser, '/forged'), /project_selection_unavailable/)
      const base = [
        'app.notifyRendererMounted',
        'app.openWindow',
        'app.openExternalUrl',
        'app.setWindowBadge'
      ]
      assert.deepEqual(transmitted, base)
      click(key)
      assert.equal(await exposed.ipc.invoke(chooser), selection)
      await assert.rejects(exposed.ipc.invoke(chooser), /project_selection_unavailable/)
      selection = null
      click(key)
      assert.equal(await exposed.ipc.invoke(chooser), null)
      selection = '/not/a/ticket'
      click(key)
      assert.equal(await exposed.ipc.invoke(chooser), '/not/a/ticket')
      assert.deepEqual(transmitted, [...base, chooser, chooser, chooser])
      continue
    }
    assert.equal(await exposed.ipc.invoke('cli.getState'), 'state')
    assert.throws(
      () => exposed.ipc.on(shared.IPC_PUSH_CHANNELS.appNextSessionTarget, () => {}),
      /Blocked IPC on/
    )
    await assert.rejects(exposed.ipc.invoke(chooser), /project_selection_unavailable/)
    if (nativeEnabled) {
      assert.equal(await exposed.ipc.invoke('nativeWorkspaceMeta.available'), 'state')
      assert.equal(await exposed.ipc.invoke('nativeWorkspaceMeta.roostSupported'), 'state')
      const stopRoost = exposed.ipc.on('nativeWorkspaceMeta.roost', () => {})
      assert.equal(typeof stopRoost, 'function')
      assert.deepEqual(transmitted, [
        'cli.getState',
        'nativeWorkspaceMeta.available',
        'nativeWorkspaceMeta.roostSupported'
      ])
    } else {
      await assert.rejects(
        exposed.ipc.invoke('nativeWorkspaceMeta.available'),
        /Blocked IPC invoke/
      )
      await assert.rejects(
        exposed.ipc.invoke('nativeWorkspaceMeta.roostSupported'),
        /Blocked IPC invoke/
      )
      assert.deepEqual(transmitted, ['cli.getState'])
    }
  }
})

void test('packaged Windows renderer admission ignores path casing without admitting other directories or recovery privileges', () => {
  const windows = { platform: 'win32', mainDirectory: 'c:\\x\\out\\main' }
  for (const entry of ['index.html', 'devbar.html']) {
    assert.equal(isTrustedProductRendererUrl(`file:///C:/x/out/renderer/${entry}`, windows), true)
    assert.equal(
      isTrustedProductRendererUrl(`file:///c:/X/OUT/RENDERER/${entry.toUpperCase()}`, windows),
      true
    )
    assert.equal(
      isTrustedProductRendererUrl(`file:///C:/elsewhere/out/renderer/${entry}`, windows),
      false
    )
  }
  const recovery = 'file:///C:/x/out/renderer/recovery.html'
  assert.equal(isTrustedProductRendererUrl(recovery, windows), false)
  assert.equal(
    isTrustedProductRendererUrl(recovery, { ...windows, channel: 'cli.terminate' }),
    false
  )
  for (const channel of ['app.requestRendererReload', 'app.reportRendererFatalError']) {
    assert.equal(isTrustedProductRendererUrl(recovery, { ...windows, channel }), true)
    assert.equal(
      isTrustedProductRendererUrl('file:///C:/other/out/renderer/recovery.html', {
        ...windows,
        channel
      }),
      false
    )
  }
  for (const sender of [
    'https://example.com/x/out/renderer/index.html',
    'file://remote/C:/x/out/renderer/index.html',
    'file:///C:/x/out/renderer%2Findex.html'
  ]) {
    assert.equal(isTrustedProductRendererUrl(sender, windows), false)
  }
  for (const platform of ['linux', 'darwin']) {
    const posix = { platform, mainDirectory: '/x/out/main' }
    assert.equal(isTrustedProductRendererUrl('file:///x/out/renderer/index.html', posix), true)
    assert.equal(isTrustedProductRendererUrl('file:///X/out/renderer/index.html', posix), false)
    assert.equal(isTrustedProductRendererUrl('file:///x/out/renderer/INDEX.HTML', posix), false)
    assert.equal(isTrustedProductRendererUrl('file:///other/out/renderer/index.html', posix), false)
  }
})

void test('Today window targets admit only a workspace, member and date before becoming a window route', async () => {
  const { parseTodayWindowTarget, getTodayWindowPath } = await import('../today-window-target.ts')
  const target = parseTodayWindowTarget({
    workspace: 'acme',
    member: 'local:user one',
    date: '2026-11-21',
    extra: 'dropped'
  })
  assert.deepEqual(target, { workspace: 'acme', member: 'local:user one', date: '2026-11-21' })
  const url = new URL(getTodayWindowPath(target), 'lody://app')
  assert.equal(url.pathname, '/acme/today-window')
  assert.equal(url.searchParams.get('window'), 'today')
  assert.equal(url.searchParams.get('member'), 'local:user one')
  assert.equal(url.searchParams.get('date'), '2026-11-21')
  assert.equal(getTodayWindowPath({ workspace: 'acme' }), '/acme/today-window?window=today')
  for (const raw of [
    null,
    {},
    { workspace: '../acme' },
    { workspace: 'acme/sessions' },
    { workspace: 'acme', date: '2026-11-21T00:00' },
    { workspace: 'acme', member: 7 },
    { workspace: 'acme', member: 'x'.repeat(257) }
  ])
    assert.throws(() => parseTodayWindowTarget(raw), /Invalid Today window target/)
})

void test('cloud and encrypted NativeWorkspaceMetaIpc enforces write guards, admit fallback allowlist, sessionVersion freshness, sender fences, and backlog claim release', async () => {
  const { EventEmitter } = await import('node:events')
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { runInThisContext } = await import('node:vm')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const ts = require('typescript')
  const { LoroDoc } = createRequire(
    new URL('../../../../../packages/shared/package.json', import.meta.url)
  )('loro-crdt')
  const nativeRepo = await import('@lody/shared/node/native-repo')
  const nativeRoostClient = await import('@lody/shared/node/native-roost-client')
  const nativeRoostSession = await import('@lody/shared/node/native-roost-session')
  const nativeMeta = await import('@lody/shared/node/native-workspace-meta')
  const nativeIpc = await import('@lody/shared/native-workspace-meta-ipc')
  const nativeFlockDocs = await import('@lody/shared/node/native-flock-docs')
  const nativeDocs = await import('@lody/shared/node/native-docs')
  const nativeConversationSearch = await import('@lody/shared/node/native-conversation-search')
  const shortcutHandoff = await import('@lody/shared/node/native-shortcut-handoff')
  const nativeEncryptedWorkspace = await import('@lody/shared/node/native-encrypted-workspace')

  const handlers = new Map()
  const windows = new Map()
  const productWindows = new Set()
  const electron = {
    BrowserWindow: { fromWebContents: (sender) => windows.get(sender) },
    ipcMain: {
      on() {},
      handle: (channel, handler) => handlers.set(channel, handler)
    }
  }
  const load = async (relative, deps) => {
    const exports = {}
    const code = ts.transpileModule(await readFile(new URL(relative, import.meta.url), 'utf8'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        experimentalDecorators: true
      }
    }).outputText
    runInThisContext(`(function(exports, require, __dirname, process) {\n${code}\n})`)(
      exports,
      (id) => (Object.hasOwn(deps, id) ? deps[id] : require(id)),
      '/app/out/main',
      { env: {}, platform: 'linux' }
    )
    return exports
  }
  const decoratorSource = await readFile(require.resolve('electron-ipc-decorator'), 'utf8')
  const decoratorExports = {}
  runInThisContext(`(function(exports, require) {\n${decoratorSource}\n})`)(
    decoratorExports,
    (id) => (id === 'electron' ? electron : require(id))
  )
  const senderGuard = await load('./assert-sender.ts', {
    electron,
    '../window-state': { productWindows },
    './product-renderer-url': { isTrustedProductRendererUrl },
    '../../preload/ipc-invoke-policy': { isNextIpcInvokeChannel }
  })
  const service = await load('./product-window-ipc-service.ts', {
    'electron-ipc-decorator': decoratorExports,
    './assert-sender': senderGuard,
    electron
  })

  const fixtureDir = await mkdtemp(join(tmpdir(), 'lody-native-meta-cloud-ipc-'))
  const nativeDir = join(fixtureDir, 'engine')
  const hostScript = fileURLToPath(
    new URL('../../../../../packages/shared/tests/fixtures/native-repo-host.mjs', import.meta.url)
  )

  const accessLostListeners = new Set()
  const senderClosedListeners = new Set()
  const wiping = new Set()
  let hasWorkspaceIdentity = false
  let encryptedAdmitHandler = async () => currentAccess
  let cloudAdmitCalls = 0
  let cloudMayWrite = true
  let pullRoomsHandler = async () => false

  const makeEncryptedAccess = (overrides = {}) => ({
    accountId: 'user-e2ee',
    membershipId: 'mem-1',
    mayWrite: true,
    upgradeRequired: false,
    readMachineSharing: async (machineId) => ({
      machineId,
      ownerMembershipId: 'mem-1',
      generation: 'g1',
      head: null,
      sharedWithTeam: false,
      projects: [],
      sessions: [],
      canManage: true,
      signer: null,
      needsResign: false
    }),
    ...overrides
  })
  let currentAccess = makeEncryptedAccess()

  const metaModule = await load('./services/native-workspace-meta-ipc.ts', {
    'electron-ipc-decorator': decoratorExports,
    '../ipc-service-deps': {
      getIpcServiceDeps: () => ({
        authService: {
          getCachedSessionIdentity: () => ({ userId: 'user-e2ee', generation: 1 })
        }
      })
    },
    '../product-window-ipc-service': service,
    '../../platform': {
      isLocalPlatform: () => false,
      nativeWorkspaceMetaEnabled: () => true,
      readLocalPlatformSnapshot: async () => null
    },
    '../../services/cli-service': {
      bundledNativeRepoHostLauncher: () => ({ command: process.execPath, args: [hostScript] })
    },
    '../../services/e2ee-account-runtime': {
      desktopE2eeHasWorkspaceIdentity: async () => hasWorkspaceIdentity
    },
    '@lody/shared/node/native-repo': {
      ...nativeRepo,
      isNativeEncryptedWorkspaceEnabled: () => true,
      isNativeWorkspaceMetaEnabled: () => true,
      nativeRepoDataDir: () => nativeDir,
      connectNativeRepo: (options) =>
        nativeRepo.connectNativeRepo({ ...options, dataDir: nativeDir }),
      pullNativeRooms: (client, workspaceId, rooms) => pullRoomsHandler(client, workspaceId, rooms)
    },
    '@lody/shared/node/native-roost-client': nativeRoostClient,
    '@lody/shared/node/native-roost-session': nativeRoostSession,
    '@lody/shared/node/native-workspace-meta': nativeMeta,
    '@lody/shared/node/native-conversation-search': nativeConversationSearch,
    '@lody/shared/node/native-flock-docs': nativeFlockDocs,
    '@lody/shared/node/native-docs': {
      ...nativeDocs,
      nativeRoutesTodayPages: async () => true
    },
    '@lody/shared/node/native-shortcut-handoff': shortcutHandoff,
    '@lody/shared/native-workspace-meta-ipc': nativeIpc,
    '@lody/shared/node/native-encrypted-workspace': nativeEncryptedWorkspace,
    '../../services/native-encrypted-access': {
      admitNativeEncryptedReader: (senderId, workspaceId, conn) =>
        encryptedAdmitHandler(senderId, workspaceId, conn),
      encryptedReaderAccount: async () => 'user-e2ee',
      removeNativeEncryptedWorkspace: async () => {}
    },
    '../../services/native-cloud-access': {
      admitNativeCloudReader: async () => {
        cloudAdmitCalls += 1
        return {
          kind: 'cloud',
          accountId: 'user-cloud',
          mayWrite: cloudMayWrite,
          readWorkspaceVisibility: async () => ({
            visibleMachineIds: new Set(['m-1']),
            ownedMachineIds: new Set(['m-1']),
            visibleProjectKeys: new Set(),
            readSharedSessions: new Map()
          })
        }
      },
      cloudReaderAccount: async () => 'user-cloud'
    },
    '../../services/native-session-read': await import('../services/native-session-read.ts'),
    '../../services/native-views': await import('../services/native-views.ts'),
    '../../services/native-encrypted-workspaces': {
      isNativeWorkspaceWiping: (workspaceId) => wiping.has(workspaceId),
      onNativeAccessLost: (listener) => {
        accessLostListeners.add(listener)
        return () => accessLostListeners.delete(listener)
      },
      onNativeSenderWorkspaceClosed: (listener) => {
        senderClosedListeners.add(listener)
        return () => senderClosedListeners.delete(listener)
      }
    }
  })

  new metaModule.NativeWorkspaceMetaIpc()

  let nextId = 10
  const makeWindow = () => {
    const sender = new EventEmitter()
    sender.id = nextId++
    sender.mainFrame = { url: 'file:///app/out/renderer/index.html' }
    sender.isDestroyed = () => false
    sender.send = (channel, value) => sender.emit(channel, value)
    const owner = { webContents: sender, isDestroyed: () => false }
    windows.set(sender, owner)
    productWindows.add(owner)
    return { sender, senderFrame: sender.mainFrame }
  }
  const win1 = makeWindow()
  const win2 = makeWindow()
  const ws = 'ws_cloud_e1'
  const flockPayload = new TextEncoder().encode(
    JSON.stringify({
      version: 0,
      entries: { '["k","1"]': { c: '1,0,renderer', d: { ok: true } } }
    })
  )
  const sampleDoc = new LoroDoc()
  sampleDoc.getMap('m').set('ok', true)
  sampleDoc.commit()
  const docUpdate = sampleDoc.export({ mode: 'update' })

  try {
    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: {
        kind: 'upsert-doc',
        docId: 'session-s1',
        patch: { machineId: 'm-1', userId: 'user-e2ee', title: 'S1' }
      }
    })

    currentAccess = makeEncryptedAccess({ mayWrite: false, upgradeRequired: true })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.commit')(win1, {
        workspaceId: ws,
        command: { kind: 'upsert-doc', docId: 'session-s1', patch: { title: 'Blocked' } }
      }),
      { message: 'e2ee_upgrade_required' }
    )
    for (const flockDocId of [
      `${ws}:wf:workspace`,
      `${ws}:mf:m-1`,
      `${ws}:sr`,
      `${ws}:shortcut-index`,
      `shortcut-local:${ws}:user-e2ee`
    ]) {
      await assert.rejects(
        handlers.get('nativeWorkspaceMeta.commitFlockDoc')(win1, {
          workspaceId: ws,
          flockDocId,
          payloads: [flockPayload]
        }),
        { message: 'e2ee_upgrade_required' }
      )
    }
    for (const docId of [
      'schedule-1',
      'today-user-e2ee-2026-12-10',
      'preview-comment-s1',
      `${ws}:shortcut:sc-1`,
      'shortcut-working:w-1'
    ]) {
      await assert.rejects(
        handlers.get('nativeWorkspaceMeta.commitDoc')(win1, {
          workspaceId: ws,
          docId,
          updates: [docUpdate]
        }),
        { message: 'e2ee_upgrade_required' }
      )
    }
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.applyDocPatch')(win1, {
        workspaceId: ws,
        docId: 'session-s1',
        ops: [{ op: 'set', path: ['humanInputReceipts', 'u-1'], value: { userId: 'user-e2ee' } }],
        precondition: { mode: 'rebase', base_room_tx_id: 0 }
      }),
      { message: 'e2ee_upgrade_required' }
    )

    currentAccess = makeEncryptedAccess({ mayWrite: false, upgradeRequired: false })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.commit')(win1, {
        workspaceId: ws,
        command: { kind: 'upsert-doc', docId: 'session-s1', patch: { title: 'Guest' } }
      }),
      { message: 'native_doc_write_denied' }
    )
    for (const flockDocId of [
      `${ws}:wf:workspace`,
      `${ws}:mf:m-1`,
      `${ws}:sr`,
      `${ws}:shortcut-index`
    ]) {
      await assert.rejects(
        handlers.get('nativeWorkspaceMeta.commitFlockDoc')(win1, {
          workspaceId: ws,
          flockDocId,
          payloads: [flockPayload]
        }),
        { message: 'native_doc_write_denied' }
      )
    }
    await handlers.get('nativeWorkspaceMeta.commitFlockDoc')(win1, {
      workspaceId: ws,
      flockDocId: `shortcut-local:${ws}:user-e2ee`,
      payloads: [flockPayload]
    })
    for (const docId of [
      'schedule-1',
      'today-user-e2ee-2026-12-10',
      'preview-comment-s1',
      `${ws}:shortcut:sc-1`
    ]) {
      await assert.rejects(
        handlers.get('nativeWorkspaceMeta.commitDoc')(win1, {
          workspaceId: ws,
          docId,
          updates: [docUpdate]
        }),
        { message: 'native_doc_write_denied' }
      )
    }
    await handlers.get('nativeWorkspaceMeta.commitDoc')(win1, {
      workspaceId: ws,
      docId: 'shortcut-working:w-1',
      updates: [docUpdate]
    })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.applyDocPatch')(win1, {
        workspaceId: ws,
        docId: 'session-s1',
        ops: [{ op: 'set', path: ['humanInputReceipts', 'u-1'], value: { userId: 'user-e2ee' } }],
        precondition: { mode: 'rebase', base_room_tx_id: 0 }
      }),
      { message: 'native_doc_write_denied' }
    )

    cloudAdmitCalls = 0
    for (const code of [
      'native_access_lost',
      'e2ee_device_revoked',
      'e2ee_member_removed',
      'e2ee_custody_locked',
      'e2ee_restart-required: Restart Lody'
    ]) {
      encryptedAdmitHandler = async () => {
        throw new Error(code)
      }
      await assert.rejects(
        handlers.get('nativeWorkspaceMeta.ownsTodayPages')(win1, { workspaceId: ws }),
        { message: code }
      )
    }
    hasWorkspaceIdentity = true
    encryptedAdmitHandler = async () => {
      throw new Error('native_meta_scope_denied')
    }
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.ownsTodayPages')(win1, { workspaceId: ws }),
      { message: 'native_meta_scope_denied' }
    )
    wiping.add(ws)
    encryptedAdmitHandler = async () => {
      throw new Error('e2ee_missing-binding')
    }
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.ownsTodayPages')(win1, { workspaceId: ws }),
      { message: 'native_access_lost' }
    )
    wiping.delete(ws)
    assert.equal(cloudAdmitCalls, 0)

    encryptedAdmitHandler = async () => {
      throw new Error('e2ee_missing-binding')
    }
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.ownsTodayPages')(win1, { workspaceId: ws }),
      true
    )
    assert.equal(cloudAdmitCalls, 1)

    hasWorkspaceIdentity = false
    encryptedAdmitHandler = async () => {
      throw new Error('native_meta_scope_denied')
    }
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.ownsTodayPages')(win1, { workspaceId: ws }),
      true
    )
    assert.equal(cloudAdmitCalls, 2)

    currentAccess = makeEncryptedAccess()
    encryptedAdmitHandler = async () => currentAccess

    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: { kind: 'delete-doc', docId: 'session-s1' }
    })

    pullRoomsHandler = async () => false
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          await handlers.get('nativeWorkspaceMeta.sessionVersion')(win1, {
            workspaceId: ws,
            docId: 'session-s1'
          })
        )
      ),
      { pulled: false, version: {}, deleted: false }
    )

    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'meta')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-s1'], value: true }
        ])
      }
      return true
    }
    const restoredVersion = await handlers.get('nativeWorkspaceMeta.sessionVersion')(win1, {
      workspaceId: ws,
      docId: 'session-s1'
    })
    assert.equal(restoredVersion.pulled, true)
    assert.equal(restoredVersion.deleted, false)

    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: { kind: 'delete-doc', docId: 'session-s1' }
    })
    pullRoomsHandler = async () => true
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          await handlers.get('nativeWorkspaceMeta.sessionVersion')(win1, {
            workspaceId: ws,
            docId: 'session-s1'
          })
        )
      ),
      { pulled: true, version: {}, deleted: true }
    )

    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'meta')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-fresh'], value: true },
          { op: 'put', key: ['m', 'session-fresh', 'machineId'], value: 'm-1' },
          { op: 'put', key: ['m', 'session-fresh', 'userId'], value: 'user-e2ee' }
        ])
      }
      return true
    }
    const freshVersion = await handlers.get('nativeWorkspaceMeta.sessionVersion')(win1, {
      workspaceId: ws,
      docId: 'session-fresh'
    })
    assert.equal(freshVersion.pulled, true)
    assert.equal(freshVersion.deleted, false)

    let normalPathMetaPulls = 0
    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'loro_doc' && r.id === 'session-fresh')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-fresh'], value: false }
        ])
        return true
      }
      if (rooms.some((r) => r.kind === 'meta')) {
        normalPathMetaPulls += 1
        return false
      }
      return true
    }
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          await handlers.get('nativeWorkspaceMeta.sessionVersion')(win1, {
            workspaceId: ws,
            docId: 'session-fresh'
          })
        )
      ),
      { pulled: false, version: {}, deleted: false }
    )
    assert.equal(normalPathMetaPulls, 1)

    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: {
        kind: 'upsert-doc',
        docId: 'session-normal-confirmed',
        patch: { machineId: 'm-1', userId: 'user-e2ee', title: 'Normal Confirmed' }
      }
    })
    let normalConfirmedMetaPulls = 0
    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'loro_doc' && r.id === 'session-normal-confirmed')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-normal-confirmed'], value: false }
        ])
        return true
      }
      if (rooms.some((r) => r.kind === 'meta')) {
        normalConfirmedMetaPulls += 1
        return true
      }
      return true
    }
    assert.deepEqual(
      JSON.parse(
        JSON.stringify(
          await handlers.get('nativeWorkspaceMeta.sessionVersion')(win1, {
            workspaceId: ws,
            docId: 'session-normal-confirmed'
          })
        )
      ),
      { pulled: true, version: {}, deleted: true }
    )
    assert.equal(normalConfirmedMetaPulls, 1)

    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: {
        kind: 'upsert-doc',
        docId: 'session-normal-restored',
        patch: { machineId: 'm-1', userId: 'user-e2ee', title: 'Normal Restored' }
      }
    })
    let normalRestoredMetaPulls = 0
    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'loro_doc' && r.id === 'session-normal-restored')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-normal-restored'], value: false }
        ])
        return true
      }
      if (rooms.some((r) => r.kind === 'meta')) {
        normalRestoredMetaPulls += 1
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-normal-restored'], value: true }
        ])
        return true
      }
      return true
    }
    const normalRestoredRes = await handlers.get('nativeWorkspaceMeta.sessionVersion')(win1, {
      workspaceId: ws,
      docId: 'session-normal-restored'
    })
    assert.equal(normalRestoredRes.deleted, false)
    assert.equal(normalRestoredMetaPulls, 1)

    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: {
        kind: 'upsert-doc',
        docId: 'session-fresh',
        patch: { machineId: 'm-1', userId: 'user-e2ee', title: 'Restored Fresh' }
      }
    })

    const win1Updates = []
    const win2Updates = []
    win1.sender.on(nativeIpc.NATIVE_META_CHANNEL, (event) => win1Updates.push(event))
    win2.sender.on(nativeIpc.NATIVE_META_CHANNEL, (event) => win2Updates.push(event))
    await handlers.get('nativeWorkspaceMeta.open')(win1, {
      workspaceId: ws,
      observationId: '00000000-0000-4000-8000-000000000101'
    })
    await handlers.get('nativeWorkspaceMeta.open')(win2, {
      workspaceId: ws,
      observationId: '00000000-0000-4000-8000-000000000102'
    })

    const claimed1 = await handlers.get('nativeWorkspaceMeta.beginLegacyBacklog')(win1, {
      workspaceId: ws,
      source: 'renderer:win-claim',
      restart: false
    })
    assert.deepEqual([...claimed1], [])
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.beginLegacyBacklog')(win2, {
        workspaceId: ws,
        source: 'renderer:win-claim',
        restart: false
      }),
      null
    )

    const admitGate = Promise.withResolvers()
    encryptedAdmitHandler = async (senderId) => {
      if (senderId === win1.sender.id) await admitGate.promise
      return currentAccess
    }
    const inFlightWin1Commit = handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: { kind: 'upsert-doc', docId: 'session-fresh', patch: { title: 'Stale Win1' } }
    })
    await new Promise((resolve) => setImmediate(resolve))
    for (const listener of senderClosedListeners) listener(win1.sender.id, ws)
    admitGate.resolve()
    await assert.rejects(inFlightWin1Commit, { message: 'native_access_lost' })
    encryptedAdmitHandler = async () => currentAccess

    const win1CountAfterClose = win1Updates.length
    const win2CountBeforeCommit = win2Updates.length
    await handlers.get('nativeWorkspaceMeta.commit')(win2, {
      workspaceId: ws,
      command: { kind: 'upsert-doc', docId: 'session-fresh', patch: { title: 'Win2 Live' } }
    })
    assert.equal(win1Updates.length, win1CountAfterClose)
    assert.equal(win2Updates.length, win2CountBeforeCommit + 1)

    assert.deepEqual(
      [
        ...(await handlers.get('nativeWorkspaceMeta.beginLegacyBacklog')(win2, {
          workspaceId: ws,
          source: 'renderer:win-claim',
          restart: false
        }))
      ],
      []
    )
    win2.sender.emit('did-start-navigation', {}, 'file:///other', false, true)
    assert.deepEqual(
      [
        ...(await handlers.get('nativeWorkspaceMeta.beginLegacyBacklog')(win1, {
          workspaceId: ws,
          source: 'renderer:win-claim',
          restart: false
        }))
      ],
      []
    )
    win1.sender.emit('render-process-gone')
    assert.deepEqual(
      [
        ...(await handlers.get('nativeWorkspaceMeta.beginLegacyBacklog')(win2, {
          workspaceId: ws,
          source: 'renderer:win-claim',
          restart: false
        }))
      ],
      []
    )
    for (const listener of accessLostListeners) listener(ws)
    assert.deepEqual(
      [
        ...(await handlers.get('nativeWorkspaceMeta.beginLegacyBacklog')(win1, {
          workspaceId: ws,
          source: 'renderer:win-claim',
          restart: false
        }))
      ],
      []
    )
    await handlers.get('nativeWorkspaceMeta.endLegacyBacklog')(win1, {
      workspaceId: ws,
      source: 'renderer:win-claim'
    })

    const throwingWin = makeWindow()
    throwingWin.sender.send = () => {
      throw new Error('render frame disposed')
    }
    await handlers.get('nativeWorkspaceMeta.open')(throwingWin, {
      workspaceId: ws,
      observationId: '00000000-0000-4000-8000-000000000103'
    })
    const commitAfterThrowSend = await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: { kind: 'upsert-doc', docId: 'session-fresh', patch: { title: 'Safe Send' } }
    })
    assert.equal(commitAfterThrowSend.outcome, 'committed')

    currentAccess = makeEncryptedAccess()
    encryptedAdmitHandler = async () => currentAccess
    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: {
        kind: 'upsert-doc',
        docId: 'session-roost-enc',
        patch: {
          id: 'roost-enc',
          historyBackend: 'roost',
          machineId: 'm-1',
          userId: 'user-e2ee'
        }
      }
    })
    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: {
        kind: 'upsert-doc',
        docId: 'session-roost-private',
        patch: {
          id: 'roost-private',
          historyBackend: 'roost',
          machineId: 'm-other',
          userId: 'user-other'
        }
      }
    })
    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: {
        kind: 'upsert-doc',
        docId: 'session-loro-enc',
        patch: {
          id: 'loro-enc',
          historyBackend: 'loro',
          machineId: 'm-1',
          userId: 'user-e2ee'
        }
      }
    })

    const encTurn = {
      id: 'ru-enc-1',
      role: 'user',
      userId: 'user-e2ee',
      timestamp: '2026-12-10T00:00:00.000Z',
      items: [{ type: 'text', text: 'encrypted roost' }]
    }
    currentAccess = makeEncryptedAccess({ mayWrite: false, upgradeRequired: true })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        entry: encTurn
      }),
      { message: 'e2ee_upgrade_required' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReplaceTurn')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        turnId: 'ru-enc-1',
        turn: encTurn
      }),
      { message: 'e2ee_upgrade_required' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostRespondPermission')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        requestId: 'req-1',
        outcome: { outcome: 'cancelled' }
      }),
      { message: 'e2ee_upgrade_required' }
    )
    pullRoomsHandler = async () => false
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'roost-missing-under-upgrade',
        direction: 'latest',
        limit: 10
      }),
      { message: 'e2ee_upgrade_required' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostObserve')(win1, {
        workspaceId: ws,
        sessionId: 'roost-missing-under-upgrade',
        observationId: '00000000-0000-4000-8000-000000000200'
      }),
      { message: 'e2ee_upgrade_required' }
    )

    currentAccess = makeEncryptedAccess({ mayWrite: false, upgradeRequired: false })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        entry: encTurn
      }),
      { message: 'native_doc_write_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReplaceTurn')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        turnId: 'ru-enc-1',
        turn: encTurn
      }),
      { message: 'native_doc_write_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostRespondPermission')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        requestId: 'req-1',
        outcome: { outcome: 'cancelled' }
      }),
      { message: 'native_doc_write_denied' }
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostCount')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc'
      }),
      0
    )

    currentAccess = makeEncryptedAccess({
      readMachineSharing: async (machineId) => ({
        machineId,
        ownerMembershipId: machineId === 'm-1' ? 'mem-1' : 'mem-other',
        generation: 'g1',
        head: null,
        sharedWithTeam: false,
        projects: [],
        sessions: [],
        canManage: machineId === 'm-1',
        signer: null,
        needsResign: false
      })
    })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'roost-private',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_doc_read_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostObserve')(win1, {
        workspaceId: ws,
        sessionId: 'roost-private',
        observationId: '00000000-0000-4000-8000-000000000201'
      }),
      { message: 'native_doc_read_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(win1, {
        workspaceId: ws,
        sessionId: 'roost-private',
        entry: encTurn
      }),
      { message: 'native_doc_write_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'loro-enc',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_roost_session_mismatch' }
    )

    pullRoomsHandler = async () => false
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'roost-unpulled',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_roost_meta_unpulled' }
    )

    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: ws,
      command: { kind: 'delete-doc', docId: 'session-roost-enc' }
    })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_roost_meta_unpulled' }
    )

    pullRoomsHandler = async () => true
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'roost-enc',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_roost_session_mismatch' }
    )

    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'meta')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-roost-enc'], value: true }
        ])
      }
      return true
    }
    assert.equal(
      (
        await handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
          workspaceId: ws,
          sessionId: 'roost-enc',
          direction: 'latest',
          limit: 10
        })
      ).rows.length,
      0
    )

    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'meta')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-roost-pulled-fresh'], value: true },
          { op: 'put', key: ['m', 'session-roost-pulled-fresh', 'historyBackend'], value: 'roost' },
          { op: 'put', key: ['m', 'session-roost-pulled-fresh', 'machineId'], value: 'm-1' },
          { op: 'put', key: ['m', 'session-roost-pulled-fresh', 'userId'], value: 'user-e2ee' }
        ])
      }
      return true
    }
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostCount')(win1, {
        workspaceId: ws,
        sessionId: 'roost-pulled-fresh'
      }),
      0
    )

    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'meta')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-roost-pulled-loro'], value: true },
          { op: 'put', key: ['m', 'session-roost-pulled-loro', 'historyBackend'], value: 'loro' },
          { op: 'put', key: ['m', 'session-roost-pulled-loro', 'machineId'], value: 'm-1' },
          { op: 'put', key: ['m', 'session-roost-pulled-loro', 'userId'], value: 'user-e2ee' }
        ])
      }
      return true
    }
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'roost-pulled-loro',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_roost_session_mismatch' }
    )

    pullRoomsHandler = async (client, workspaceId, rooms) => {
      if (rooms.some((r) => r.kind === 'meta')) {
        await client.flockBatch(workspaceId, { kind: 'meta', id: 'meta' }, [
          { op: 'put', key: ['e', 'session-roost-pulled-private'], value: true },
          {
            op: 'put',
            key: ['m', 'session-roost-pulled-private', 'historyBackend'],
            value: 'roost'
          },
          { op: 'put', key: ['m', 'session-roost-pulled-private', 'machineId'], value: 'm-other' },
          { op: 'put', key: ['m', 'session-roost-pulled-private', 'userId'], value: 'user-other' }
        ])
      }
      return true
    }
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: ws,
        sessionId: 'roost-pulled-private',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_doc_read_denied' }
    )

    const encWin1Events = []
    const encWin2Events = []
    win1.sender.on(nativeIpc.NATIVE_ROOST_CHANNEL, (event) => encWin1Events.push(event))
    win2.sender.on(nativeIpc.NATIVE_ROOST_CHANNEL, (event) => encWin2Events.push(event))
    const encObs1 = '00000000-0000-4000-8000-000000000211'
    const encObs2 = '00000000-0000-4000-8000-000000000212'
    await handlers.get('nativeWorkspaceMeta.roostObserve')(win1, {
      workspaceId: ws,
      sessionId: 'roost-enc',
      observationId: encObs1
    })
    await handlers.get('nativeWorkspaceMeta.roostObserve')(win2, {
      workspaceId: ws,
      sessionId: 'roost-enc',
      observationId: encObs2
    })
    await handlers.get('nativeWorkspaceMeta.roostObserve')(throwingWin, {
      workspaceId: ws,
      sessionId: 'roost-enc',
      observationId: '00000000-0000-4000-8000-000000000213'
    })
    for (const listener of senderClosedListeners) listener(win1.sender.id, ws)
    assert.ok(
      encWin1Events.some((event) => event.observationId === encObs1 && event.invalidated === true)
    )
    assert.equal(
      encWin2Events.some((event) => event.observationId === encObs2 && event.invalidated === true),
      false
    )
    await handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(win2, {
      workspaceId: ws,
      sessionId: 'roost-enc',
      entry: encTurn
    })
    while (!encWin2Events.some((event) => event.observationId === encObs2 && !event.invalidated)) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    for (const listener of accessLostListeners) listener(ws)
    assert.ok(
      encWin2Events.some((event) => event.observationId === encObs2 && event.invalidated === true)
    )

    const roostAdmitGate = Promise.withResolvers()
    encryptedAdmitHandler = async (senderId) => {
      if (senderId === win1.sender.id) await roostAdmitGate.promise
      return currentAccess
    }
    const inFlightRoostRead = handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
      workspaceId: ws,
      sessionId: 'roost-enc',
      direction: 'latest',
      limit: 10
    })
    await new Promise((resolve) => setImmediate(resolve))
    for (const listener of senderClosedListeners) listener(win1.sender.id, ws)
    roostAdmitGate.resolve()
    await assert.rejects(inFlightRoostRead, { message: 'native_access_lost' })
    encryptedAdmitHandler = async () => currentAccess
    assert.equal(
      (
        await handlers.get('nativeWorkspaceMeta.roostReadPage')(win2, {
          workspaceId: ws,
          sessionId: 'roost-enc',
          direction: 'latest',
          limit: 10
        })
      ).rows.length,
      1
    )

    encryptedAdmitHandler = async () => {
      throw new Error('e2ee_missing-binding')
    }
    cloudMayWrite = true
    const cloudWs = 'ws_plaintext_roost'
    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: cloudWs,
      command: {
        kind: 'upsert-doc',
        docId: 'session-roost-cloud',
        patch: {
          id: 'roost-cloud',
          historyBackend: 'roost',
          machineId: 'm-1',
          userId: 'user-cloud'
        }
      }
    })
    await handlers.get('nativeWorkspaceMeta.commit')(win1, {
      workspaceId: cloudWs,
      command: {
        kind: 'upsert-doc',
        docId: 'session-roost-cloud-private',
        patch: {
          id: 'roost-cloud-private',
          historyBackend: 'roost',
          machineId: 'm-unshared',
          userId: 'user-other'
        }
      }
    })
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.roostSupported')(win1, { workspaceId: cloudWs }),
      true
    )
    assert.equal(
      await handlers.get('nativeWorkspaceMeta.needsLegacyDoc')(win1, {
        workspaceId: cloudWs,
        docId: 'preview-comment-cloud-state',
        source: 'renderer:test-window'
      }),
      false
    )
    const cloudObsId = '00000000-0000-4000-8000-000000000301'
    const cloudEvents = []
    win2.sender.on(nativeIpc.NATIVE_ROOST_CHANNEL, (event) => {
      if (event.observationId === cloudObsId) cloudEvents.push(event)
    })
    await handlers.get('nativeWorkspaceMeta.roostObserve')(win2, {
      workspaceId: cloudWs,
      sessionId: 'roost-cloud',
      observationId: cloudObsId
    })
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud',
        entry: {
          id: 'ru-cloud-forged',
          role: 'user',
          userId: 'user-other',
          timestamp: '2026-12-10T00:00:00.000Z',
          items: [{ type: 'text', text: 'forged cloud user' }]
        }
      }),
      /native_roost_user_id_mismatch/
    )
    const cloudTurn = {
      id: 'ru-cloud-1',
      role: 'user',
      userId: 'user-cloud',
      timestamp: '2026-12-10T00:00:00.000Z',
      items: [{ type: 'text', text: 'plaintext cloud roost' }]
    }
    assert.deepEqual(
      await handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud',
        entry: cloudTurn
      }),
      { turnId: 'ru-cloud-1', active: true }
    )
    while (!cloudEvents.some((event) => !event.invalidated)) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(
      (
        await handlers.get('nativeWorkspaceMeta.roostReadPage')(win2, {
          workspaceId: cloudWs,
          sessionId: 'roost-cloud',
          direction: 'latest',
          limit: 10
        })
      ).rows[0].turnId,
      'ru-cloud-1'
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud-private',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_doc_read_denied' }
    )
    pullRoomsHandler = async () => false
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReadPage')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud-unpulled',
        direction: 'latest',
        limit: 10
      }),
      { message: 'native_roost_meta_unpulled' }
    )
    cloudMayWrite = false
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostAcceptUserTurn')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud',
        entry: cloudTurn
      }),
      { message: 'native_doc_write_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostReplaceTurn')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud',
        turnId: 'ru-cloud-1',
        turn: cloudTurn
      }),
      { message: 'native_doc_write_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostRespondPermission')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud',
        requestId: 'req-1',
        outcome: { outcome: 'cancelled' }
      }),
      { message: 'native_doc_write_denied' }
    )
    await assert.rejects(
      handlers.get('nativeWorkspaceMeta.roostApplyHistoryAction')(win1, {
        workspaceId: cloudWs,
        sessionId: 'roost-cloud',
        action: {
          kind: 'bot-action-resolved',
          turnId: 'a-1',
          bubbleId: 'b-1',
          actionId: 'act-1',
          resolution: { status: 'executed', summary: 'ok', resolvedAt: 1 }
        }
      }),
      { message: 'native_doc_write_denied' }
    )
    for (const listener of accessLostListeners) listener(cloudWs)
    assert.ok(cloudEvents.some((event) => event.invalidated === true))
  } finally {
    const raw = await readFile(join(nativeDir, 'engine.json'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (raw) {
      const connection = await nativeRepo.connectNativeRepo({
        dataDir: nativeDir,
        launcher: () => {}
      })
      await connection.close()
      const { pid } = JSON.parse(raw)
      process.kill(pid, 'SIGTERM')
      while (
        (() => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        })()
      )
        await new Promise((resolve) => setImmediate(resolve))
    }
    await rm(fixtureDir, { recursive: true, force: true })
  }
})
