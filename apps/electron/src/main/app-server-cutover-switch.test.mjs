import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const plain = (value) => JSON.parse(JSON.stringify(value))

async function loadCutoverModule(options = {}) {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), 'lody-cutover-test-'))
  const releaseChannel = options.releaseChannel ?? 'stable'
  const platform = options.platform ?? 'cloud'
  const source = await readFile(new URL('./app-server-cutover-switch.ts', import.meta.url), 'utf8')
  const exports = {}
  const deps = {
    '@lody/shared/node/installation-profile': {
      getLodyDataDir: () => dataDir
    },
    '@lody/shared/node/native-repo': await import('@lody/shared/node/native-repo'),
    './platform': {
      mainPlatformKind: platform,
      desktopInstallationProfile: {
        releaseChannel
      }
    },
    // `null` models a package built without lody-app-server.
    './services/app-server-binary': {
      resolveBundledAppServerBinary: () =>
        options.appServerBinary === undefined
          ? '/packaged/lody-app-server'
          : options.appServerBinary
    }
  }
  const fakeProcess = {
    pid: process.pid,
    // Never the host's platform: these tests describe Nightly on Linux unless they say otherwise.
    platform: options.processPlatform ?? 'linux',
    env: { ...(options.env ?? {}) }
  }
  runInNewContext(
    ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
    }).outputText,
    {
      exports,
      process: fakeProcess,
      require: (id) => (Object.hasOwn(deps, id) ? deps[id] : require(id))
    }
  )
  return { ...exports, dataDir, fakeProcess }
}

void test('resolveAppServerCutoverSwitch enforces strict D4-A precedence: env > setting > default', async () => {
  const mod = await loadCutoverModule({ releaseChannel: 'nightly' })
  try {
    assert.deepEqual(
      plain(mod.resolveAppServerCutoverSwitch({}, {}, { channel: 'stable', defaultEnabled: true })),
      {
        enabled: false,
        source: 'default',
        modules: {
          workspaceMeta: false,
          roostSessions: false,
          todayBridge: false,
          e2eeRuntime: false
        }
      }
    )

    assert.equal(
      mod.resolveAppServerCutoverSwitch(
        {},
        { setting: true },
        { channel: 'stable', settingEnables: false }
      ).enabled,
      false
    )

    const nightlySetting = mod.resolveAppServerCutoverSwitch(
      {},
      { setting: true, modules: { workspaceMeta: true, roostSessions: false } },
      { channel: 'nightly', settingEnables: true }
    )
    assert.equal(nightlySetting.enabled, true)
    assert.equal(nightlySetting.source, 'setting')
    assert.deepEqual(plain(nightlySetting.modules), {
      workspaceMeta: true,
      roostSessions: false,
      todayBridge: true,
      e2eeRuntime: true
    })

    const envOverridesSetting = mod.resolveAppServerCutoverSwitch(
      {
        LODY_DESKTOP_APP_SERVER: '1',
        LODY_DESKTOP_APP_SERVER_MODULES: 'step2'
      },
      {
        setting: false
      },
      { channel: 'stable', defaultEnabled: false }
    )
    assert.deepEqual(plain(envOverridesSetting), {
      enabled: true,
      source: 'environment',
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false }
    })

    const envForceOff = mod.resolveAppServerCutoverSwitch(
      { LODY_DESKTOP_APP_SERVER: '0' },
      { setting: true },
      { channel: 'nightly', settingEnables: true, defaultEnabled: true }
    )
    assert.equal(envForceOff.enabled, false)
    assert.equal(envForceOff.source, 'environment')
  } finally {
    rmSync(mod.dataDir, { recursive: true, force: true })
  }
})

void test('channel isolation keeps Stable locked off while Nightly/Canary persist setting and ignore stale legacy fields', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'lody-cutover-channels-'))
  try {
    writeFileSync(
      join(sharedDir, 'app-server-cutover.json'),
      JSON.stringify({ killSwitch: { disabled: true, reason: 'legacy-stub' } }),
      'utf8'
    )

    const nightly = await loadCutoverModule({ dataDir: sharedDir, releaseChannel: 'nightly' })
    assert.equal(nightly.appServerCutoverSwitchView().settingAvailable, true)
    assert.equal(nightly.appServerCutoverSwitchView().enabled, false)

    const updated = nightly.setAppServerCutoverSetting(true, nightly.modulesForCutoverStep(1))
    assert.equal(updated.nextEnabled, true)
    assert.equal(updated.nextSource, 'setting')
    assert.equal(updated.restartRequired, true)
    assert.deepEqual(plain(updated.nextModules), {
      workspaceMeta: true,
      roostSessions: false,
      todayBridge: false,
      e2eeRuntime: false
    })

    const nightlyRestarted = await loadCutoverModule({
      dataDir: sharedDir,
      releaseChannel: 'nightly'
    })
    const restartedView = nightlyRestarted.appServerCutoverSwitchView()
    assert.equal(restartedView.enabled, true)
    assert.equal(restartedView.source, 'setting')
    assert.equal(restartedView.restartRequired, false)

    const stable = await loadCutoverModule({ dataDir: sharedDir, releaseChannel: 'stable' })
    const stableView = stable.appServerCutoverSwitchView()
    assert.equal(stableView.settingAvailable, false)
    assert.equal(stableView.enabled, false)
    assert.equal(stableView.source, 'default')
    stable.setAppServerCutoverSetting(true)
    assert.equal(stable.appServerCutoverSwitchView().nextEnabled, false)

    const canary = await loadCutoverModule({ dataDir: sharedDir, releaseChannel: 'canary' })
    assert.equal(canary.appServerCutoverSwitchView().settingAvailable, true)
    assert.equal(canary.appServerCutoverSwitchView().enabled, true)

    const cutoverFile = JSON.parse(readFileSync(join(sharedDir, 'app-server-cutover.json'), 'utf8'))
    assert.equal(cutoverFile.setting, true)
    assert.equal(cutoverFile.killSwitch, undefined)
  } finally {
    rmSync(sharedDir, { recursive: true, force: true })
  }
})

void test('the Rust Engine setting is only offered where the app-server ships: Nightly/Canary on macOS and Linux', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'lody-cutover-platforms-'))
  try {
    for (const processPlatform of ['darwin', 'linux']) {
      for (const releaseChannel of ['nightly', 'canary']) {
        const mod = await loadCutoverModule({ dataDir: sharedDir, releaseChannel, processPlatform })
        assert.equal(
          mod.appServerCutoverSwitchView().settingAvailable,
          true,
          `${releaseChannel} on ${processPlatform}`
        )
      }
    }

    const windows = await loadCutoverModule({
      dataDir: sharedDir,
      releaseChannel: 'nightly',
      processPlatform: 'win32'
    })
    assert.equal(windows.appServerCutoverSwitchView().settingAvailable, false)
    // A write the UI cannot make is refused, not stored for a later launch.
    assert.equal(windows.setAppServerCutoverSetting(true).nextEnabled, false)
    assert.equal(existsSync(join(sharedDir, 'app-server-cutover.json')), false)
    // An explicit environment override still decides on any platform.
    assert.equal(
      windows.resolveAppServerCutoverSwitch(
        { LODY_DESKTOP_APP_SERVER: '1' },
        {},
        { channel: 'nightly', platform: 'win32' }
      ).enabled,
      true
    )
    assert.equal(
      windows.resolveAppServerCutoverSwitch(
        {},
        { setting: true },
        { channel: 'nightly', platform: 'win32' }
      ).enabled,
      false
    )
  } finally {
    rmSync(sharedDir, { recursive: true, force: true })
  }
})

const ALL_MODULES = {
  workspaceMeta: true,
  roostSessions: true,
  todayBridge: true,
  e2eeRuntime: true
}
const CUTOVER_ENV_KEYS = [
  'LODY_DESKTOP_APP_SERVER',
  'LODY_DESKTOP_APP_SERVER_MODULES',
  'LODY_DESKTOP_APP_SERVER_SOURCE'
]
const cutoverKeysIn = (env) => CUTOVER_ENV_KEYS.filter((key) => Object.hasOwn(env, key))

void test('turning the Rust Engine off and restarting really returns to the legacy engine, and the switch stays writable', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'lody-cutover-cycle-'))
  // What a relaunched app inherits is whatever the running app holds in its own environment.
  const launch = (inherited) =>
    loadCutoverModule({ dataDir: sharedDir, releaseChannel: 'nightly', env: inherited })
  try {
    const first = await launch({})
    assert.equal(first.appServerCutoverSwitchView().enabled, false)
    const enabled = first.setAppServerCutoverSetting(true, ALL_MODULES)
    assert.equal(enabled.nextEnabled, true)
    assert.equal(enabled.restartRequired, true)

    // Restart now: the engine starts through the setting, and only the embedded daemon is handed
    // the resolved flags.
    const second = await launch(first.fakeProcess.env)
    const on = second.appServerCutoverSwitchView()
    assert.equal(on.enabled, true)
    assert.equal(on.source, 'setting')
    assert.deepEqual(plain(second.appServerCutoverChildEnv()), {
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_DESKTOP_APP_SERVER_MODULES: 'workspaceMeta,roostSessions,todayBridge,e2eeRuntime',
      LODY_DESKTOP_APP_SERVER_SOURCE: 'setting'
    })
    assert.deepEqual(
      cutoverKeysIn(second.fakeProcess.env),
      [],
      'the running app must not leak derived flags into the environment its relaunch inherits'
    )

    // Turn it off in the same session and restart again.
    const off = second.setAppServerCutoverSetting(false)
    assert.equal(off.nextEnabled, false)
    assert.equal(off.nextSource, 'setting')
    assert.equal(off.restartRequired, true)

    const third = await launch(second.fakeProcess.env)
    const back = third.appServerCutoverSwitchView()
    assert.equal(back.enabled, false, 'legacy engine after the restart')
    assert.equal(back.source, 'setting')
    assert.equal(back.nextSource, 'setting', 'not locked by a leaked environment variable')
    assert.equal(back.settingAvailable, true)
    assert.deepEqual(plain(third.appServerCutoverChildEnv()), {})
    // ...and it can be turned on again.
    assert.equal(third.setAppServerCutoverSetting(true, ALL_MODULES).nextEnabled, true)
  } finally {
    rmSync(sharedDir, { recursive: true, force: true })
  }
})

void test('an environment override decides the engine, stays read-only, and is passed on untouched', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'lody-cutover-env-lock-'))
  try {
    const mod = await loadCutoverModule({
      dataDir: sharedDir,
      releaseChannel: 'nightly',
      env: { LODY_DESKTOP_APP_SERVER: '1', LODY_DESKTOP_APP_SERVER_MODULES: 'step1' }
    })
    const view = mod.appServerCutoverSwitchView()
    assert.equal(view.enabled, true)
    assert.equal(view.source, 'environment')
    assert.equal(view.nextSource, 'environment')

    // A write the UI shows as locked is refused in Main too, not stored for a later launch.
    const refused = mod.setAppServerCutoverSetting(false, ALL_MODULES)
    assert.equal(refused.setting, null)
    assert.equal(refused.nextEnabled, true)
    assert.equal(existsSync(join(sharedDir, 'app-server-cutover.json')), false)

    assert.deepEqual(plain(mod.fakeProcess.env), {
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_DESKTOP_APP_SERVER_MODULES: 'step1'
    })
    assert.equal(mod.appServerCutoverChildEnv().LODY_DESKTOP_APP_SERVER_SOURCE, 'environment')
  } finally {
    rmSync(sharedDir, { recursive: true, force: true })
  }
})

void test('a package built without lody-app-server never offers the switch or starts the engine from a stored setting', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'lody-cutover-no-binary-'))
  try {
    // The setting was stored while a build that shipped the binary was installed.
    const withBinary = await loadCutoverModule({ dataDir: sharedDir, releaseChannel: 'nightly' })
    assert.equal(withBinary.appServerCutoverSwitchView().settingAvailable, true)
    withBinary.setAppServerCutoverSetting(true, ALL_MODULES)

    // A later Nightly for which the app-server build failed has no binary to start.
    const without = await loadCutoverModule({
      dataDir: sharedDir,
      releaseChannel: 'nightly',
      appServerBinary: null
    })
    const view = without.appServerCutoverSwitchView()
    assert.equal(view.settingAvailable, false)
    assert.equal(view.enabled, false, 'falls back to the legacy engine instead of a broken start')
    assert.equal(view.source, 'default')
    const before = readFileSync(join(sharedDir, 'app-server-cutover.json'), 'utf8')
    assert.equal(without.setAppServerCutoverSetting(false).setting, true)
    assert.equal(readFileSync(join(sharedDir, 'app-server-cutover.json'), 'utf8'), before)

    // An explicit environment override is the user's own decision and still applies.
    const forced = await loadCutoverModule({
      dataDir: sharedDir,
      releaseChannel: 'nightly',
      appServerBinary: null,
      env: { LODY_DESKTOP_APP_SERVER: '1' }
    })
    assert.equal(forced.appServerCutoverSwitchView().enabled, true)
  } finally {
    rmSync(sharedDir, { recursive: true, force: true })
  }
})

void test('writeBackNativeWorkspaceMeta regression safety blocks stale legacy snapshot on cutover rollback or unready bridge', async () => {
  const mod = await loadCutoverModule({ releaseChannel: 'nightly' })
  const repoDir = join(mod.dataDir, 'legacy-repo')
  mkdirSync(repoDir, { recursive: true })
  const markerPath = join(repoDir, 'native-meta-published')

  try {
    await mod.assertLegacyWorkspaceWriteBackSafe({
      directory: repoDir,
      nativeMetaEnabled: false,
      cutoverWorkspaceMetaEnabled: false,
      appServerReady: false
    })

    writeFileSync(markerPath, 'lw_test', 'utf8')

    await assert.rejects(
      mod.assertLegacyWorkspaceWriteBackSafe({
        directory: repoDir,
        nativeMetaEnabled: false,
        cutoverWorkspaceMetaEnabled: false,
        appServerReady: false
      }),
      /native_meta_write_back_pending/
    )

    await assert.rejects(
      mod.assertLegacyWorkspaceWriteBackSafe({
        directory: repoDir,
        nativeMetaEnabled: false,
        cutoverWorkspaceMetaEnabled: true,
        appServerReady: false
      }),
      /native_meta_write_back_pending/
    )

    await assert.rejects(
      mod.assertLegacyWorkspaceWriteBackSafe({
        directory: repoDir,
        nativeMetaEnabled: false,
        cutoverWorkspaceMetaEnabled: true,
        appServerReady: true
      }),
      /native_meta_write_back_pending/
    )

    await mod.assertLegacyWorkspaceWriteBackSafe({
      directory: repoDir,
      nativeMetaEnabled: false,
      cutoverWorkspaceMetaEnabled: true,
      appServerReady: true,
      workspaceWriteBackConfirmed: true
    })

    await mod.assertLegacyWorkspaceWriteBackSafe({
      directory: repoDir,
      nativeMetaEnabled: true,
      cutoverWorkspaceMetaEnabled: false,
      appServerReady: false
    })
  } finally {
    rmSync(mod.dataDir, { recursive: true, force: true })
  }
})
