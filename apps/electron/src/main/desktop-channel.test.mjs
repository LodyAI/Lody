import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AUTO_LAUNCH_ARG,
  getAutoLaunchQueryOptions,
  getAutoLaunchRegistrationSettings,
  resolveAutoLaunchEnabled,
  shouldHideMainWindowOnAutoLaunch
} from './auto-launch-policy.ts'
import { getDesktopCallbackProtocol, resolveDesktopProfile } from './desktop-channel.ts'
import { parseLocalPlatformSnapshot } from './local-platform-snapshot.ts'

const cloud = {
  platform: 'cloud',
  namespace: 'lody',
  dataDirectoryName: '.lody',
  desktopProtocol: 'lody',
  desktopProductName: 'Lody',
  desktopAppId: 'ai.lody.desktop',
  localCliHostPort: 17788
}

void test('Nightly separates desktop identity while retaining the shared CLI owner', () => {
  const nightly = resolveDesktopProfile(cloud, 'nightly')
  assert.equal(nightly.desktopProtocol, 'ai.lody.nightly')
  assert.equal(getDesktopCallbackProtocol(nightly), 'ai.lody.nightly')
  assert.equal(nightly.desktopUserDataName, 'Lody Nightly')
  assert.equal(nightly.desktopAppId, 'ai.lody.desktop.nightly')
  assert.equal(nightly.desktopIpcNamespace, 'lody-nightly')
  assert.equal(nightly.namespace, cloud.namespace)
  assert.equal(nightly.localCliHostPort, cloud.localCliHostPort)
  assert.equal(nightly.dataDirectoryName, cloud.dataDirectoryName)
  assert.equal(cloud.desktopProductName, 'Lody')
})

void test('Stable preserves existing desktop paths and local builds reject cloud channels', () => {
  const stable = resolveDesktopProfile(cloud)
  assert.equal(stable.desktopUserDataName, null)
  assert.equal(stable.desktopProtocol, 'lody')
  assert.equal(getDesktopCallbackProtocol(stable), 'ai.lody.stable')
  assert.equal(stable.desktopIpcNamespace, 'lody')
  assert.throws(() => resolveDesktopProfile(cloud, 'unknown'))
  assert.throws(() => resolveDesktopProfile(cloud, 'local'))
  const local = { ...cloud, platform: 'local', namespace: 'lody-oss', desktopProtocol: 'lody-oss' }
  assert.equal(resolveDesktopProfile(local).releaseChannel, 'local')
  assert.equal(getDesktopCallbackProtocol(local), 'lody-oss')
  assert.throws(() => resolveDesktopProfile(local, 'nightly'))
})

const validCatalog = {
  identity: { userId: 'local:user-1' },
  workspaces: [
    {
      workspaceId: 'lw_workspace-1',
      name: 'Lody',
      slug: 'local',
      role: 'owner',
      state: 'active'
    }
  ]
}

void test('rejects identity drift and multiple active local workspaces', () => {
  assert.throws(
    () => parseLocalPlatformSnapshot({ ...validCatalog, identity: { userId: 'cloud-user' } }),
    /invalid local user id/
  )
  assert.throws(
    () =>
      parseLocalPlatformSnapshot({
        ...validCatalog,
        workspaces: [...validCatalog.workspaces, { ...validCatalog.workspaces[0] }]
      }),
    /exactly one active workspace/
  )
})

void test('uses one stable identity to register and query each login item', () => {
  assert.deepEqual(getAutoLaunchQueryOptions('darwin'), { type: 'mainAppService' })
  assert.deepEqual(getAutoLaunchRegistrationSettings('darwin', true), {
    openAtLogin: true,
    type: 'mainAppService'
  })

  const windowsQuery = { args: [AUTO_LAUNCH_ARG] }
  assert.deepEqual(getAutoLaunchQueryOptions('win32'), windowsQuery)
  assert.deepEqual(getAutoLaunchRegistrationSettings('win32', true), {
    openAtLogin: true,
    ...windowsQuery
  })
  assert.deepEqual(getAutoLaunchRegistrationSettings('win32', false), {
    openAtLogin: false,
    ...windowsQuery
  })
})

void test('recognizes both current and legacy Windows login entries', () => {
  assert.equal(
    resolveAutoLaunchEnabled('win32', {
      openAtLogin: true,
      executableWillLaunchAtLogin: true
    }),
    true
  )
  assert.equal(
    resolveAutoLaunchEnabled('win32', {
      openAtLogin: false,
      executableWillLaunchAtLogin: true
    }),
    true
  )
  assert.equal(
    resolveAutoLaunchEnabled('win32', {
      openAtLogin: false,
      executableWillLaunchAtLogin: false
    }),
    false
  )
})

const baseVisibilityInput = {
  preferenceEnabled: true,
  launchedAtLogin: true,
  initialPath: '/',
  hasInitialDeepLink: false
}

void test('hides only ordinary login launches with an explicit preference', () => {
  assert.equal(shouldHideMainWindowOnAutoLaunch(baseVisibilityInput), true)
  assert.equal(
    shouldHideMainWindowOnAutoLaunch({
      ...baseVisibilityInput,
      preferenceEnabled: false
    }),
    false
  )
  assert.equal(
    shouldHideMainWindowOnAutoLaunch({
      ...baseVisibilityInput,
      launchedAtLogin: false
    }),
    false
  )
})

void test('always shows onboarding and deep-link launches', () => {
  assert.equal(
    shouldHideMainWindowOnAutoLaunch({
      ...baseVisibilityInput,
      initialPath: '/onboarding'
    }),
    false
  )
  assert.equal(
    shouldHideMainWindowOnAutoLaunch({
      ...baseVisibilityInput,
      hasInitialDeepLink: true
    }),
    false
  )
})

void test('nativeWorkspaceMetaEnabled evaluates dynamically after initNativeEngineSwitch across Nightly and Stable', async () => {
  const { readFile, mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { runInNewContext } = await import('node:vm')
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const ts = require('typescript')

  const dataDir = await mkdtemp(join(tmpdir(), 'lody-desktop-switch-'))
  const loadDesktopSwitch = async (platformName, releaseChannel, initialEnv = {}) => {
    const env = { LODY_DATA_DIR: dataDir, ...initialEnv }
    const savedDataDir = process.env.LODY_DATA_DIR
    process.env.LODY_DATA_DIR = dataDir
    const sharedInstallation = await import('@lody/shared/node/installation-profile')
    const sharedSwitch = await import('@lody/shared/node/native-engine-switch')
    const transpile = async (relative, deps, extraEnv = {}) => {
      let source = await readFile(new URL(relative, import.meta.url), 'utf8')
      source = source
        .replace(/import\.meta\.env\.VITE_LODY_PLATFORM/g, JSON.stringify(platformName))
        .replace(/import\.meta\.env\.VITE_LODY_RELEASE_CHANNEL/g, JSON.stringify(releaseChannel))
      const exports = {}
      runInNewContext(
        ts.transpileModule(source, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.CommonJS
          }
        }).outputText,
        {
          exports,
          process: { env: extraEnv, pid: process.pid },
          console,
          require: (id) => (Object.hasOwn(deps, id) ? deps[id] : require(id))
        }
      )
      return exports
    }
    const platformMod = await transpile(
      './platform.ts',
      {
        '@lody/shared/platform-kind': await import('@lody/shared/platform-kind'),
        '@lody/shared/node/local-workspace-catalog':
          await import('@lody/shared/node/local-workspace-catalog'),
        '@lody/shared/node/installation-profile': {
          ...sharedInstallation,
          isNativeWorkspaceMetaEnabled: (target = env) =>
            sharedInstallation.isNativeWorkspaceMetaEnabled(target),
          isNativeEncryptedWorkspaceEnabled: (target = env) =>
            sharedInstallation.isNativeEncryptedWorkspaceEnabled(target)
        },
        './local-platform-snapshot': await import('./local-platform-snapshot.ts'),
        './desktop-channel': await import('./desktop-channel.ts')
      },
      env
    )
    const switchMod = await transpile(
      './native-engine-switch.ts',
      {
        '@lody/shared/node/native-engine-switch': sharedSwitch,
        '@lody/shared/node/native-diagnostics':
          await import('@lody/shared/node/native-diagnostics'),
        '@lody/shared/node/native-repo': await import('@lody/shared/node/native-repo'),
        './platform': platformMod
      },
      env
    )
    return {
      env,
      platformMod,
      switchMod,
      restore: () => {
        if (savedDataDir === undefined) delete process.env.LODY_DATA_DIR
        else process.env.LODY_DATA_DIR = savedDataDir
      }
    }
  }

  try {
    const eq = (actual, expected) => assert.deepEqual({ ...actual }, expected)
    const nightly1 = await loadDesktopSwitch('cloud', 'nightly')
    try {
      assert.equal(nightly1.platformMod.nativeWorkspaceMetaEnabled(), false)
      eq(nightly1.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: true,
        encrypted: true,
        source: 'default'
      })
      assert.equal(nightly1.platformMod.nativeWorkspaceMetaEnabled(), true)
      eq(nightly1.switchMod.nativeEngineSwitchView(), {
        enabled: true,
        source: 'default',
        setting: null,
        settingAvailable: true,
        nextSource: 'default',
        restartRequired: false
      })
      eq(nightly1.switchMod.setNativeEngineSetting(false), {
        enabled: true,
        source: 'default',
        setting: false,
        settingAvailable: true,
        nextSource: 'setting',
        restartRequired: true
      })
      assert.equal(nightly1.platformMod.nativeWorkspaceMetaEnabled(), true)
    } finally {
      nightly1.restore()
    }

    const nightly2 = await loadDesktopSwitch('cloud', 'nightly')
    try {
      eq(nightly2.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: false,
        encrypted: false,
        source: 'setting'
      })
      assert.equal(nightly2.platformMod.nativeWorkspaceMetaEnabled(), false)
      eq(nightly2.switchMod.setNativeEngineSetting(true), {
        enabled: false,
        source: 'setting',
        setting: true,
        settingAvailable: true,
        nextSource: 'setting',
        restartRequired: true
      })
    } finally {
      nightly2.restore()
    }

    const stable = await loadDesktopSwitch('cloud', 'stable')
    try {
      eq(stable.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: false,
        encrypted: false,
        source: 'default'
      })
      assert.equal(stable.platformMod.nativeWorkspaceMetaEnabled(), false)
      eq(stable.switchMod.nativeEngineSwitchView(), {
        enabled: false,
        source: 'default',
        setting: true,
        settingAvailable: false,
        nextSource: 'default',
        restartRequired: false
      })
    } finally {
      stable.restore()
    }

    await writeFile(
      join(dataDir, 'native-engine.json'),
      JSON.stringify({ remote: { disabled: true, receivedAt: 100 } })
    )
    const nightlyStale = await loadDesktopSwitch('cloud', 'nightly')
    try {
      eq(nightlyStale.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: true,
        encrypted: true,
        source: 'default'
      })
      assert.equal(nightlyStale.platformMod.nativeWorkspaceMetaEnabled(), true)
    } finally {
      nightlyStale.restore()
    }

    const beforeRelaunch = await loadDesktopSwitch('cloud', 'nightly')
    let relaunchedEnv
    try {
      eq(beforeRelaunch.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: true,
        encrypted: true,
        source: 'default'
      })
      assert.equal(beforeRelaunch.env.LODY_NATIVE_ENGINE_SOURCE, 'default')
      eq(beforeRelaunch.switchMod.setNativeEngineSetting(false), {
        enabled: true,
        source: 'default',
        setting: false,
        settingAvailable: true,
        nextSource: 'setting',
        restartRequired: true
      })
      beforeRelaunch.switchMod.restoreNativeEngineLaunchEnv()
      assert.equal(beforeRelaunch.env.LODY_NATIVE_WORKSPACE_META, undefined)
      assert.equal(beforeRelaunch.env.LODY_NATIVE_E2EE, undefined)
      assert.equal(beforeRelaunch.env.LODY_NATIVE_ENGINE_SOURCE, undefined)
      relaunchedEnv = { ...beforeRelaunch.env }
    } finally {
      beforeRelaunch.restore()
    }

    const afterRelaunch = await loadDesktopSwitch('cloud', 'nightly', relaunchedEnv)
    try {
      eq(afterRelaunch.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: false,
        encrypted: false,
        source: 'setting'
      })
      assert.equal(afterRelaunch.platformMod.nativeWorkspaceMetaEnabled(), false)
      eq(afterRelaunch.switchMod.nativeEngineSwitchView(), {
        enabled: false,
        source: 'setting',
        setting: false,
        settingAvailable: true,
        nextSource: 'setting',
        restartRequired: false
      })
    } finally {
      afterRelaunch.restore()
    }

    const envOverride = await loadDesktopSwitch('cloud', 'nightly', {
      LODY_NATIVE_WORKSPACE_META: '1',
      LODY_NATIVE_E2EE: '1'
    })
    let envOverrideNext
    try {
      eq(envOverride.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: true,
        encrypted: true,
        source: 'environment'
      })
      envOverride.switchMod.restoreNativeEngineLaunchEnv()
      assert.equal(envOverride.env.LODY_NATIVE_WORKSPACE_META, '1')
      assert.equal(envOverride.env.LODY_NATIVE_E2EE, '1')
      assert.equal(envOverride.env.LODY_NATIVE_ENGINE_SOURCE, undefined)
      envOverrideNext = { ...envOverride.env }
    } finally {
      envOverride.restore()
    }

    const afterEnvOverrideRelaunch = await loadDesktopSwitch('cloud', 'nightly', envOverrideNext)
    try {
      eq(afterEnvOverrideRelaunch.switchMod.initNativeEngineSwitch(), {
        workspaceMeta: true,
        encrypted: true,
        source: 'environment'
      })
    } finally {
      afterEnvOverrideRelaunch.restore()
    }
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})
