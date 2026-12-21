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
    }
  }
  const fakeProcess = {
    pid: process.pid,
    platform: options.processPlatform ?? process.platform,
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
