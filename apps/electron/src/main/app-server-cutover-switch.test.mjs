import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

void test('resolveAppServerCutoverSwitch enforces strict D4-A precedence: env > cloud kill-switch > setting > default', async () => {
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
        },
        killSwitchActive: false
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

    const killed = mod.resolveAppServerCutoverSwitch(
      {},
      {
        setting: true,
        killSwitch: { disabled: true, reason: 'incident-123' }
      },
      { channel: 'nightly', settingEnables: true, defaultEnabled: true }
    )
    assert.deepEqual(plain(killed), {
      enabled: false,
      source: 'cloud_kill_switch',
      modules: {
        workspaceMeta: false,
        roostSessions: false,
        todayBridge: false,
        e2eeRuntime: false
      },
      killSwitchActive: true
    })

    const envOverridesKillSwitch = mod.resolveAppServerCutoverSwitch(
      {
        LODY_DESKTOP_APP_SERVER: '1',
        LODY_DESKTOP_APP_SERVER_MODULES: 'step2'
      },
      {
        setting: false,
        killSwitch: { disabled: true, reason: 'incident-123' }
      },
      { channel: 'stable', defaultEnabled: false }
    )
    assert.deepEqual(plain(envOverridesKillSwitch), {
      enabled: true,
      source: 'environment',
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false },
      killSwitchActive: true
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

void test('channel isolation keeps Stable locked off while Nightly/Canary can persist setting and react to Cloud Kill-Switch', async () => {
  const sharedDir = mkdtempSync(join(tmpdir(), 'lody-cutover-channels-'))
  try {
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

    const killEvents = []
    canary.onAppServerCloudKillSwitch((ev) => killEvents.push(ev))
    const killedView = canary.setAppServerCloudKillSwitch({
      disabled: true,
      reason: 'emergency-rollback'
    })
    assert.equal(killEvents.length, 1)
    assert.equal(killEvents[0].reason, 'emergency-rollback')
    assert.equal(killedView.nextEnabled, false)
    assert.equal(killedView.nextSource, 'cloud_kill_switch')
    assert.equal(killedView.restartRequired, true)

    const canaryAfterKill = await loadCutoverModule({
      dataDir: sharedDir,
      releaseChannel: 'canary'
    })
    assert.equal(canaryAfterKill.appServerCutoverSwitchView().enabled, false)
    assert.equal(canaryAfterKill.appServerCutoverSwitchView().source, 'cloud_kill_switch')

    const cutoverFile = JSON.parse(readFileSync(join(sharedDir, 'app-server-cutover.json'), 'utf8'))
    assert.equal(cutoverFile.killSwitch.disabled, true)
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

    await mod.assertLegacyWorkspaceWriteBackSafe({
      directory: repoDir,
      nativeMetaEnabled: false,
      cutoverWorkspaceMetaEnabled: true,
      appServerReady: true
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
