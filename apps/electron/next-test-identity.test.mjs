import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  EXISTING_CHANNEL_APP_IDS,
  EXISTING_CHANNEL_KEYCHAIN_SERVICES,
  EXISTING_CHANNEL_PRODUCT_NAMES,
  EXISTING_CHANNEL_PROTOCOLS,
  NEXT_TEST_CHANNEL,
  NEXT_TEST_IDENTITY,
  assertNextTestRuntimeIsolation,
  assertPackagedNextTestArtifactIsolation,
  nextTestBuilderOverrides,
  resolveNextTestBuildProfile,
  resolveNextTestIsolationPaths
} from './next-test-identity.mjs'
import { resolveElectronReleaseProfile } from './release-profile.mjs'
import { createCloudPackagingPlan } from './package-electron.mjs'
import { createLocalNextPackagingPlan } from './scripts/package-next-local.mjs'
import { withDesktopResourceProtocols } from './scripts/desktop-protocols.mjs'
import {
  isAppServerPackaged,
  isAppServerPackagingRequired,
  resolveBuilderReleaseChannel
} from './scripts/app-server-packaging.mjs'
import { isCanonicalWasmRequiredForChannel } from './scripts/build-next-wasm.mjs'

function makeNextTestEnv(extra = {}) {
  return {
    VITE_LODY_PLATFORM: 'cloud',
    LODY_PLATFORM: 'cloud',
    LODY_ENV: 'production',
    LODY_RELEASE_CHANNEL: NEXT_TEST_CHANNEL,
    LODY_LOCAL_TEST_BUILD: '1',
    LODY_NEXT_TEST_BUILD_NUMBER: '1',
    LODY_NEXT_TEST_VERSION: '0.114.0-next-test.1',
    LODY_SOURCE_SHA: 'a'.repeat(40),
    LODY_BUILD_TIMESTAMP: '2027-01-02T00:00:00.000Z',
    LODY_BUILD_RUN_ID: '1',
    VITE_CONVEX_DEPLOY_URL: 'http://127.0.0.1:18443',
    VITE_CONVEX_SITE_URL: 'http://127.0.0.1:18443',
    VITE_SERVER_URL: 'http://127.0.0.1:18443',
    VITE_SITE_URL: 'http://127.0.0.1:18443',
    ...extra
  }
}

function makeTempDirs(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'lody-next-test-identity-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  const appData = path.join(home, 'Library', 'Application Support')
  mkdirSync(appData, { recursive: true })
  return { root, home, appData }
}

function writePlist(plistPath, entries) {
  mkdirSync(path.dirname(plistPath), { recursive: true })
  const body = Object.entries(entries)
    .map(([key, value]) => {
      if (Array.isArray(value)) {
        const items = value
          .map(
            (scheme) =>
              `<dict><key>CFBundleURLSchemes</key><array><string>${scheme}</string></array></dict>`
          )
          .join('')
        return `<key>${key}</key><array>${items}</array>`
      }
      return `<key>${key}</key><string>${value}</string>`
    })
    .join('\n')
  writeFileSync(
    plistPath,
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n${body}\n</dict></plist>\n`,
    'utf8'
  )
}

void test('Lody Next Test identity does not overlap any existing channel identity, keychain, or protocol', () => {
  assert.equal(NEXT_TEST_CHANNEL, 'next-test')
  assert.equal(NEXT_TEST_IDENTITY.productName, 'Lody Next Test')
  assert.equal(NEXT_TEST_IDENTITY.appId, 'ai.lody.desktop.next-test')
  assert.equal(NEXT_TEST_IDENTITY.keychainServiceName, 'Lody Next Test Safe Storage')
  assert.equal(NEXT_TEST_IDENTITY.userDataName, 'Lody Next Test')
  assert.equal(NEXT_TEST_IDENTITY.dataDirName, 'Lody Next Test Data')
  assert.equal(NEXT_TEST_IDENTITY.ipcNamespace, 'lody-next-test')
  assert.deepEqual(NEXT_TEST_IDENTITY.registeredProtocols, [])

  assert.equal(EXISTING_CHANNEL_APP_IDS.includes(NEXT_TEST_IDENTITY.appId), false)
  assert.equal(EXISTING_CHANNEL_PRODUCT_NAMES.includes(NEXT_TEST_IDENTITY.productName), false)
  assert.equal(
    EXISTING_CHANNEL_KEYCHAIN_SERVICES.includes(NEXT_TEST_IDENTITY.keychainServiceName),
    false
  )
  assert.equal(NEXT_TEST_IDENTITY.dataDirName.startsWith('.lody'), false)
  assert.notEqual(NEXT_TEST_IDENTITY.userDataName, NEXT_TEST_IDENTITY.dataDirName)
  for (const scheme of EXISTING_CHANNEL_PROTOCOLS) {
    assert.equal(NEXT_TEST_IDENTITY.registeredProtocols.includes(scheme), false)
  }

  // Empty protocol list must stay empty through withDesktopResourceProtocols so lody:// is never injected.
  assert.deepEqual(withDesktopResourceProtocols([]), [])
})

void test('next-test profile is local-only and fails closed in CI or release flows', () => {
  const validEnv = makeNextTestEnv()
  const profile = resolveElectronReleaseProfile({
    environment: 'production',
    baseVersion: '0.113.1',
    env: validEnv
  })
  assert.equal(profile.channel, 'next-test')
  assert.equal(profile.version, '0.114.0-next-test.1')

  // Must refuse without LODY_LOCAL_TEST_BUILD=1
  assert.throws(
    () =>
      resolveElectronReleaseProfile({
        environment: 'production',
        baseVersion: '0.113.1',
        env: makeNextTestEnv({ LODY_LOCAL_TEST_BUILD: '' })
      }),
    /LODY_LOCAL_TEST_BUILD=1/
  )

  // Must refuse in CI / GitHub Actions
  for (const ciEnv of [{ CI: 'true' }, { GITHUB_ACTIONS: 'true' }]) {
    assert.throws(() => resolveNextTestBuildProfile(makeNextTestEnv(ciEnv)), /local-only|CI/i)
  }

  // Must refuse staging environment
  assert.throws(
    () =>
      resolveElectronReleaseProfile({
        environment: 'staging',
        baseVersion: '0.113.1',
        env: validEnv
      }),
    /Unsupported Electron environment\/channel/
  )

  // Nightly/Stable/Staging profiles remain completely unchanged
  const stable = resolveElectronReleaseProfile({
    environment: 'production',
    baseVersion: '0.113.1',
    env: {}
  })
  assert.deepEqual(stable, { channel: 'stable', version: '0.113.1' })

  const staging = resolveElectronReleaseProfile({
    environment: 'staging',
    baseVersion: '0.113.1',
    env: {}
  })
  assert.deepEqual(staging, { channel: 'staging', version: '0.113.1' })
})

void test('runtime fail-closed isolation check accepts clean Lody Next Test paths and rejects any missing or overlapping isolation', (t) => {
  const { root, home, appData } = makeTempDirs(t)
  const resolved = resolveNextTestIsolationPaths({ homeDir: home, appDataDir: appData, env: {} })
  assert.equal(resolved.userDataDir, path.join(appData, 'Lody Next Test'))
  assert.equal(resolved.dataDir, path.join(appData, 'Lody Next Test Data'))
  assert.equal(resolved.xdgStateDir, path.join(resolved.dataDir, 'xdg-state'))

  const validPlist = path.join(root, 'Lody Next Test.app', 'Contents', 'Info.plist')
  writePlist(validPlist, {
    CFBundleIdentifier: 'ai.lody.desktop.next-test',
    CFBundleName: 'Lody Next Test',
    CFBundleDisplayName: 'Lody Next Test'
  })

  const validInput = {
    appId: NEXT_TEST_IDENTITY.appId,
    productName: NEXT_TEST_IDENTITY.productName,
    appName: NEXT_TEST_IDENTITY.productName,
    keychainServiceName: NEXT_TEST_IDENTITY.keychainServiceName,
    userDataDir: resolved.userDataDir,
    dataDir: resolved.dataDir,
    homeDir: home,
    appDataDir: appData,
    registeredProtocols: [],
    disableProtocolRegistration: true,
    useCloudDesktopExclusionLock: false,
    autoUpdateDisabled: true,
    platform: 'darwin',
    isPackaged: true,
    infoPlistPath: validPlist
  }

  assert.doesNotThrow(() => assertNextTestRuntimeIsolation(validInput))

  // Every single missing or overlapping isolation property must fail closed (never fall back)
  const invalidCases = [
    ['wrong appId (stable)', { appId: 'ai.lody.desktop' }],
    ['wrong appId (nightly)', { appId: 'ai.lody.desktop.nightly' }],
    ['wrong productName', { productName: 'Lody Nightly' }],
    ['mismatched app.getName()', { appName: 'Lody' }],
    ['overlapping keychain service', { keychainServiceName: 'Lody Nightly Safe Storage' }],
    ['missing dataDir', { dataDir: '' }],
    ['relative dataDir', { dataDir: 'relative/data' }],
    ['missing userDataDir', { userDataDir: '' }],
    ['dataDir == userDataDir', { dataDir: resolved.userDataDir }],
    ['dataDir inside userDataDir', { dataDir: path.join(resolved.userDataDir, 'data') }],
    ['dataDir == ~/.lody', { dataDir: path.join(home, '.lody') }],
    ['dataDir inside ~/.lody', { dataDir: path.join(home, '.lody', 'sub') }],
    ['dataDir == ~/.lody-oss', { dataDir: path.join(home, '.lody-oss') }],
    ['dataDir == ~/.lody-nightly', { dataDir: path.join(home, '.lody-nightly') }],
    [
      'dataDir == ~/.lody-next-test (matches ~/.lody*)',
      { dataDir: path.join(home, '.lody-next-test') }
    ],
    ['dataDir == $HOME', { dataDir: home }],
    ['userDataDir == appData/Lody', { userDataDir: path.join(appData, 'Lody') }],
    ['userDataDir == appData/Lody Nightly', { userDataDir: path.join(appData, 'Lody Nightly') }],
    ['userDataDir == appData/Lody OSS', { userDataDir: path.join(appData, 'Lody OSS') }],
    ['protocol registration not disabled', { disableProtocolRegistration: false }],
    ['registeredProtocols contains lody', { registeredProtocols: ['lody'] }],
    ['cloud desktop lock enabled', { useCloudDesktopExclusionLock: true }],
    ['auto-update not disabled', { autoUpdateDisabled: false }],
    ['missing packaged Info.plist', { infoPlistPath: path.join(root, 'missing-Info.plist') }]
  ]

  for (const [label, override] of invalidCases) {
    assert.throws(
      () => assertNextTestRuntimeIsolation({ ...validInput, ...override }),
      /isolation|Lody Next Test/i,
      `expected failure for: ${label}`
    )
  }

  // Symlink resolving into ~/.lody must also fail closed
  const defaultLody = path.join(home, '.lody')
  mkdirSync(defaultLody, { recursive: true })
  const symlinkDir = path.join(root, 'sneaky-link')
  symlinkSync(defaultLody, symlinkDir)
  assert.throws(
    () => assertNextTestRuntimeIsolation({ ...validInput, dataDir: symlinkDir }),
    /overlap|isolation|Lody Next Test/i
  )

  // Packaged Info.plist carrying CFBundleURLTypes or SUFeedURL must fail closed
  const plistWithUrl = path.join(root, 'url-Info.plist')
  writePlist(plistWithUrl, {
    CFBundleIdentifier: 'ai.lody.desktop.next-test',
    CFBundleName: 'Lody Next Test',
    CFBundleDisplayName: 'Lody Next Test',
    CFBundleURLTypes: ['lody']
  })
  assert.throws(
    () => assertNextTestRuntimeIsolation({ ...validInput, infoPlistPath: plistWithUrl }),
    /CFBundleURLTypes|protocol/i
  )

  const plistWithSparkle = path.join(root, 'sparkle-Info.plist')
  writePlist(plistWithSparkle, {
    CFBundleIdentifier: 'ai.lody.desktop.next-test',
    CFBundleName: 'Lody Next Test',
    CFBundleDisplayName: 'Lody Next Test',
    SUFeedURL: 'https://updates.example.com/appcast.xml'
  })
  assert.throws(
    () => assertNextTestRuntimeIsolation({ ...validInput, infoPlistPath: plistWithSparkle }),
    /SUFeedURL|auto-update/i
  )
})

void test('packaged artifact isolation gate validates macOS bundle metadata, zero URL schemes, zero updater files', (t) => {
  const { root } = makeTempDirs(t)
  const appOutDir = path.join(root, 'dist', 'mac-arm64')
  const appBundle = path.join(appOutDir, 'Lody Next Test.app')
  const plistPath = path.join(appBundle, 'Contents', 'Info.plist')
  const resourcesDir = path.join(appBundle, 'Contents', 'Resources')
  mkdirSync(resourcesDir, { recursive: true })

  writePlist(plistPath, {
    CFBundleIdentifier: 'ai.lody.desktop.next-test',
    CFBundleName: 'Lody Next Test',
    CFBundleDisplayName: 'Lody Next Test'
  })
  assert.doesNotThrow(() =>
    assertPackagedNextTestArtifactIsolation({
      appOutDir,
      resourcesDir,
      productFilename: 'Lody Next Test',
      platform: 'darwin'
    })
  )

  // Adding app-update.yml must fail closed
  const appUpdateYml = path.join(resourcesDir, 'app-update.yml')
  writeFileSync(appUpdateYml, 'provider: generic\nurl: https://example.com\n', 'utf8')
  assert.throws(
    () =>
      assertPackagedNextTestArtifactIsolation({
        appOutDir,
        resourcesDir,
        productFilename: 'Lody Next Test',
        platform: 'darwin'
      }),
    /app-update\.yml/
  )
  rmSync(appUpdateYml)

  // Adding CFBundleURLTypes must fail closed
  writePlist(plistPath, {
    CFBundleIdentifier: 'ai.lody.desktop.next-test',
    CFBundleName: 'Lody Next Test',
    CFBundleDisplayName: 'Lody Next Test',
    CFBundleURLTypes: ['ai.lody.nightly']
  })
  assert.throws(
    () =>
      assertPackagedNextTestArtifactIsolation({
        appOutDir,
        resourcesDir,
        productFilename: 'Lody Next Test',
        platform: 'darwin'
      }),
    /CFBundleURLTypes/
  )
})

void test('next-test builder overrides disable protocols and auto-update and require app-server + wasm', () => {
  const profile = resolveNextTestBuildProfile(makeNextTestEnv())
  const overrides = nextTestBuilderOverrides(profile, { linuxArtifactArch: 'arm64' })
  assert.equal(overrides.appId, 'ai.lody.desktop.next-test')
  assert.equal(overrides.productName, 'Lody Next Test')
  assert.deepEqual(overrides.protocols, [])
  assert.equal(overrides.publish, null)
  assert.equal(overrides.extraMetadata.name, 'lody-next-test')
  assert.equal(overrides.extraMetadata.desktopName, 'ai.lody.desktop.next-test.desktop')
  assert.equal(overrides.extraMetadata.lodyBuild.channel, 'next-test')
  assert.equal(overrides.mac.notarize, false)

  assert.equal(
    resolveBuilderReleaseChannel(
      { extraMetadata: { lodyBuild: profile } },
      {
        LODY_RELEASE_CHANNEL: 'next-test'
      }
    ),
    'next-test'
  )
  assert.equal(isAppServerPackaged({ channel: 'next-test', platform: 'darwin' }), true)
  assert.equal(isAppServerPackagingRequired({ channel: 'next-test', platform: 'darwin' }), true)
  assert.equal(isAppServerPackaged({ channel: 'next-test', platform: 'win32' }), false)
  assert.equal(isCanonicalWasmRequiredForChannel('next-test'), true)
})

void test('package:next-test local plan enforces local-only isolated channel without update URL and refuses publish', () => {
  const plan = createLocalNextPackagingPlan({
    argv: ['--test-identity', '--target', 'mac-arm64', '--dir'],
    env: {
      VITE_CONVEX_DEPLOY_URL: 'http://127.0.0.1:18443',
      VITE_CONVEX_SITE_URL: 'http://127.0.0.1:18443',
      VITE_SERVER_URL: 'http://127.0.0.1:18443',
      VITE_SITE_URL: 'http://127.0.0.1:18443'
    },
    gitHeadSha: 'b'.repeat(40)
  })
  assert.equal(plan.profile.channel, 'next-test')
  assert.equal(plan.env.LODY_RELEASE_CHANNEL, 'next-test')
  assert.equal(plan.env.LODY_LOCAL_TEST_BUILD, '1')
  assert.equal(plan.env.LODY_REQUIRE_CANONICAL_WASM, '1')
  assert.equal(plan.env.VITE_ELECTRON_UPDATE_URL, undefined)
  assert.equal(plan.env.VITE_ELECTRON_UPDATE_CHANNEL, undefined)

  // Publish other than never must fail closed in createCloudPackagingPlan
  assert.throws(
    () =>
      createCloudPackagingPlan({
        packageArguments: ['--production', '--mac', '--arm64', '--publish', 'always'],
        generatedDirectory: tmpdir(),
        env: makeNextTestEnv()
      }),
    /--publish never|local-only/i
  )
})
