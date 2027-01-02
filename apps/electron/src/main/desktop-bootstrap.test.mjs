import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const bootstrapSource = await readFile(new URL('./desktop-bootstrap.ts', import.meta.url), 'utf8')
const installationProfileMod = await import('@lody/shared/node/installation-profile')
const nextTestIdentityMod = await import('../../next-test-identity.mjs')
const compiledBootstrap = ts.transpileModule(bootstrapSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText

function runBootstrap({
  nextBuild = false,
  nextCloudBuild = false,
  localPlatform = true,
  packaged = false,
  releaseChannel = localPlatform ? 'local' : 'stable',
  desktopProductName,
  desktopAppId,
  desktopKeychainServiceName,
  desktopUserDataName = null,
  desktopDataDirName = null,
  registeredProtocols,
  disableProtocolRegistration = false,
  useCloudDesktopExclusionLock = !localPlatform,
  autoUpdateDisabled = false,
  env = {},
  home,
  appData,
  platform = 'win32',
  execPath = process.execPath
}) {
  const paths = new Map()
  const switches = []
  const exitCodes = []
  let logInstalled = false
  let appName = desktopProductName ?? (localPlatform ? 'Lody OSS' : 'Lody')
  const app = {
    isPackaged: packaged,
    commandLine: { appendSwitch: (...args) => switches.push(args) },
    getPath: (name) => {
      if (name === 'home') return home
      if (name === 'appData') return appData
      throw new Error(`unexpected app.getPath(${name})`)
    },
    setPath: (name, value) => {
      paths.set(name, value)
    },
    setAppLogsPath: (value) => {
      paths.set('logs', value)
    },
    getName: () => appName,
    setName: (name) => {
      appName = name
    },
    exit: (code) => {
      exitCodes.push(code)
    }
  }
  const deps = {
    electron: { app },
    '@lody/shared/node/installation-profile': installationProfileMod,
    '../../next-test-identity.mjs': nextTestIdentityMod,
    './platform': {
      desktopInstallationProfile: {
        releaseChannel,
        desktopProductName: desktopProductName ?? (localPlatform ? 'Lody OSS' : 'Lody'),
        desktopAppId: desktopAppId ?? (localPlatform ? 'dev.loro.lody.oss' : 'ai.lody.desktop'),
        desktopKeychainServiceName:
          desktopKeychainServiceName ??
          `${desktopProductName ?? (localPlatform ? 'Lody OSS' : 'Lody')} Safe Storage`,
        desktopUserDataName,
        desktopDataDirName,
        registeredProtocols:
          registeredProtocols ?? (localPlatform ? ['lody', 'lody-oss'] : ['lody']),
        disableProtocolRegistration,
        useCloudDesktopExclusionLock,
        autoUpdateDisabled
      },
      isLocalPlatform: () => localPlatform
    },
    './desktop-log': {
      installDesktopLog: () => {
        logInstalled = true
      }
    },
    './renderer-hang-diagnostics': { enableRendererHangStacks: () => {} },
    './services/local-file-resource-protocol': { registerLocalFileResourceScheme: () => {} },
    './services/devbar/control': { initialDevbarControl: () => ({ enabled: false }) },
    './window-runtime-policy': {
      resolveProcessMainWindowRuntimePolicy: () => ({ suppressAppActivation: false })
    }
  }
  const runtimeEnv = { ...env }
  runInNewContext(compiledBootstrap, {
    exports: {},
    process: { platform, argv: [], env: runtimeEnv, execPath },
    require: (id) => (Object.hasOwn(deps, id) ? deps[id] : require(id)),
    __LODY_NEXT_BUILD__: nextBuild,
    __LODY_NEXT_CLOUD_BUILD__: nextCloudBuild
  })
  return { paths, switches, exitCodes, logInstalled, env: runtimeEnv, appName }
}

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'lody-next-bootstrap-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const appData = join(root, 'appData')
  const data = join(root, 'isolated-data')
  const profile = join(root, 'isolated-profile')
  mkdirSync(home, { recursive: true })
  mkdirSync(appData, { recursive: true })
  return { root, home, appData, data, profile }
}

void test('rejects __LODY_NEXT_CLOUD_BUILD__ without __LODY_NEXT_BUILD__', (t) => {
  const f = makeFixture(t)
  assert.throws(
    () =>
      runBootstrap({
        nextBuild: false,
        nextCloudBuild: true,
        localPlatform: false,
        home: f.home,
        appData: f.appData,
        env: { LODY_NEXT: '1', LODY_DATA_DIR: f.data, LODY_ELECTRON_USER_DATA_DIR: f.profile }
      }),
    /requires __LODY_NEXT_BUILD__/
  )
})

void test('allows unpackaged Next cloud build with isolated non-overlapping absolute directories', (t) => {
  const f = makeFixture(t)
  const result = runBootstrap({
    nextBuild: true,
    nextCloudBuild: true,
    localPlatform: false,
    home: f.home,
    appData: f.appData,
    env: { LODY_NEXT: '1', LODY_DATA_DIR: f.data, LODY_ELECTRON_USER_DATA_DIR: f.profile }
  })
  assert.equal(result.paths.get('userData'), f.profile)
  assert.equal(result.paths.get('sessionData'), f.profile)
  assert.equal(result.logInstalled, true)
})

void test('rejects Next cloud build when packaged, local platform, missing env, or overlapping dirs', (t) => {
  const f = makeFixture(t)
  const baseEnv = {
    LODY_NEXT: '1',
    LODY_DATA_DIR: f.data,
    LODY_ELECTRON_USER_DATA_DIR: f.profile
  }
  const cases = [
    { name: 'packaged', packaged: true, env: baseEnv },
    { name: 'local platform', localPlatform: true, env: baseEnv },
    {
      name: 'missing LODY_NEXT',
      env: { LODY_DATA_DIR: f.data, LODY_ELECTRON_USER_DATA_DIR: f.profile }
    },
    { name: 'relative data dir', env: { ...baseEnv, LODY_DATA_DIR: 'relative/data' } },
    {
      name: 'relative profile dir',
      env: { ...baseEnv, LODY_ELECTRON_USER_DATA_DIR: 'relative/profile' }
    },
    {
      name: 'nested data inside profile',
      env: { ...baseEnv, LODY_DATA_DIR: join(f.profile, 'nested') }
    },
    {
      name: 'regular ~/.lody',
      env: { ...baseEnv, LODY_DATA_DIR: join(f.home, '.lody') }
    },
    {
      name: 'regular ~/.lody-oss',
      env: { ...baseEnv, LODY_DATA_DIR: join(f.home, '.lody-oss') }
    },
    {
      name: 'regular appData/Lody',
      env: { ...baseEnv, LODY_ELECTRON_USER_DATA_DIR: join(f.appData, 'Lody') }
    },
    {
      name: 'regular appData/Lody Nightly',
      env: { ...baseEnv, LODY_ELECTRON_USER_DATA_DIR: join(f.appData, 'Lody Nightly') }
    }
  ]
  for (const c of cases) {
    assert.throws(
      () =>
        runBootstrap({
          nextBuild: true,
          nextCloudBuild: true,
          localPlatform: c.localPlatform ?? false,
          packaged: c.packaged ?? false,
          home: f.home,
          appData: f.appData,
          env: c.env
        }),
      /LODY_NEXT=1/,
      c.name
    )
  }

  const symlinkToRegular = join(f.root, 'link-to-lody')
  mkdirSync(join(f.home, '.lody'), { recursive: true })
  symlinkSync(join(f.home, '.lody'), symlinkToRegular)
  assert.throws(
    () =>
      runBootstrap({
        nextBuild: true,
        nextCloudBuild: true,
        localPlatform: false,
        home: f.home,
        appData: f.appData,
        env: { ...baseEnv, LODY_DATA_DIR: symlinkToRegular }
      }),
    /cannot share the regular Lody/
  )
})

void test('preserves local Next and non-Next bootstrap behavior', (t) => {
  const f = makeFixture(t)
  const nextEnv = {
    LODY_NEXT: '1',
    LODY_DATA_DIR: f.data,
    LODY_ELECTRON_USER_DATA_DIR: f.profile
  }
  assert.throws(
    () =>
      runBootstrap({
        nextBuild: true,
        nextCloudBuild: false,
        localPlatform: false,
        home: f.home,
        appData: f.appData,
        env: nextEnv
      }),
    /unpackaged local build/
  )
  const localNext = runBootstrap({
    nextBuild: true,
    nextCloudBuild: false,
    localPlatform: true,
    home: f.home,
    appData: f.appData,
    env: nextEnv
  })
  assert.equal(localNext.paths.get('userData'), f.profile)

  const normalNightly = runBootstrap({
    nextBuild: false,
    nextCloudBuild: false,
    localPlatform: false,
    desktopUserDataName: 'Lody Nightly',
    home: f.home,
    appData: f.appData,
    env: {}
  })
  assert.equal(normalNightly.paths.get('userData'), join(f.appData, 'Lody Nightly'))
  assert.equal(normalNightly.paths.get('sessionData'), join(f.appData, 'Lody Nightly'))
  assert.equal(normalNightly.logInstalled, true)

  const unpackagedIsolatedNightly = runBootstrap({
    nextBuild: false,
    nextCloudBuild: false,
    localPlatform: false,
    packaged: false,
    desktopUserDataName: 'Lody Nightly',
    home: f.home,
    appData: f.appData,
    env: { LODY_ELECTRON_USER_DATA_DIR: f.profile }
  })
  assert.equal(unpackagedIsolatedNightly.paths.get('userData'), f.profile)
  assert.equal(unpackagedIsolatedNightly.paths.get('sessionData'), f.profile)
  assert.equal(unpackagedIsolatedNightly.logInstalled, true)

  const packagedNightlyIgnoresOverride = runBootstrap({
    nextBuild: false,
    nextCloudBuild: false,
    localPlatform: false,
    packaged: true,
    desktopUserDataName: 'Lody Nightly',
    home: f.home,
    appData: f.appData,
    env: { LODY_ELECTRON_USER_DATA_DIR: f.profile }
  })
  assert.equal(
    packagedNightlyIgnoresOverride.paths.get('userData'),
    join(f.appData, 'Lody Nightly')
  )
  assert.equal(
    packagedNightlyIgnoresOverride.paths.get('sessionData'),
    join(f.appData, 'Lody Nightly')
  )
  assert.equal(packagedNightlyIgnoresOverride.logInstalled, true)
})

void test('next-test bootstrap isolates userData and LODY_DATA_DIR and fails closed on missing or overlapping isolation', (t) => {
  const f = makeFixture(t)
  const nextTestProfile = {
    nextBuild: false,
    nextCloudBuild: false,
    localPlatform: false,
    packaged: false,
    releaseChannel: 'next-test',
    desktopProductName: 'Lody Next Test',
    desktopAppId: 'ai.lody.desktop.next-test',
    desktopKeychainServiceName: 'Lody Next Test Safe Storage',
    desktopUserDataName: 'Lody Next Test',
    desktopDataDirName: 'Lody Next Test Data',
    registeredProtocols: [],
    disableProtocolRegistration: true,
    useCloudDesktopExclusionLock: false,
    autoUpdateDisabled: true,
    home: f.home,
    appData: f.appData
  }

  const ok = runBootstrap({ ...nextTestProfile, env: {} })
  assert.equal(ok.paths.get('userData'), join(f.appData, 'Lody Next Test'))
  assert.equal(ok.paths.get('sessionData'), join(f.appData, 'Lody Next Test'))
  assert.equal(ok.env.LODY_DATA_DIR, join(f.appData, 'Lody Next Test Data'))
  assert.equal(ok.env.XDG_STATE_HOME, join(f.appData, 'Lody Next Test Data', 'xdg-state'))
  assert.equal(ok.logInstalled, true)

  // Polluted LODY_DATA_DIR pointing at ~/.lody must refuse to start (never fall back)
  assert.throws(
    () => runBootstrap({ ...nextTestProfile, env: { LODY_DATA_DIR: join(f.home, '.lody') } }),
    /isolation|Lody Next Test/i
  )

  // Missing protocol disablement or updater disablement must refuse to start
  assert.throws(
    () => runBootstrap({ ...nextTestProfile, disableProtocolRegistration: false, env: {} }),
    /isolation|protocol/i
  )
  assert.throws(
    () => runBootstrap({ ...nextTestProfile, autoUpdateDisabled: false, env: {} }),
    /isolation|auto-update/i
  )
})
