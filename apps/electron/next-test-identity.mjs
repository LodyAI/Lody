import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateNightlyBuildIdentity } from './nightly-candidate.mjs'
import { nightlyVersionBase } from './nightly-version.mjs'

export const NEXT_TEST_CHANNEL = 'next-test'

export const NEXT_TEST_IDENTITY = Object.freeze({
  channel: NEXT_TEST_CHANNEL,
  appId: 'ai.lody.desktop.next-test',
  productName: 'Lody Next Test',
  keychainServiceName: 'Lody Next Test Safe Storage',
  userDataName: 'Lody Next Test',
  dataDirName: 'Lody Next Test Data',
  ipcNamespace: 'lody-next-test',
  packageName: 'lody-next-test',
  desktopName: 'ai.lody.desktop.next-test.desktop',
  linuxExecutableName: 'lodyNextTest',
  winExecutableName: 'lody-next-test',
  /** Never registered in OS Info.plist / .desktop / Windows registry. */
  registeredProtocols: Object.freeze([]),
  /** Better Auth Origin header compatibility only; never registered with the OS. */
  betterAuthOriginProtocol: 'ai.lody.nightly',
  manualLoginCallbackProtocols: Object.freeze(['ai.lody.nightly', 'ai.lody.stable', 'lody'])
})

export const EXISTING_CHANNEL_APP_IDS = Object.freeze([
  'ai.lody.desktop',
  'ai.lody.desktop.nightly',
  'ai.lody.desktop.staging',
  'ai.lody.desktop.canary',
  'dev.loro.lody.oss'
])

export const EXISTING_CHANNEL_PRODUCT_NAMES = Object.freeze([
  'Lody',
  'Lody Nightly',
  'Lody Staging',
  'Lody Canary',
  'Lody OSS',
  'Electron',
  '@lody/electron'
])

export const EXISTING_CHANNEL_KEYCHAIN_SERVICES = Object.freeze([
  'Lody Safe Storage',
  'Lody Nightly Safe Storage',
  'Lody Staging Safe Storage',
  'Lody Canary Safe Storage',
  'Lody OSS Safe Storage',
  'Electron Safe Storage',
  '@lody/electron Safe Storage',
  'Chromium Safe Storage'
])

export const EXISTING_CHANNEL_USER_DATA_NAMES = Object.freeze([
  'Lody',
  'Lody Nightly',
  'Lody Staging',
  'Lody Canary',
  'Lody OSS',
  'Electron',
  '@lody/electron'
])

export const EXISTING_CHANNEL_DATA_DIR_NAMES = Object.freeze([
  '.lody',
  '.lody-oss',
  '.lody-staging',
  '.lody-nightly',
  '.lody-canary'
])

export const EXISTING_CHANNEL_PROTOCOLS = Object.freeze([
  'lody',
  'ai.lody.stable',
  'ai.lody.nightly',
  'lody-oss'
])

const component = '(0|[1-9]\\d{0,7})'
const nextTestVersionPattern = new RegExp(
  `^${component}\\.${component}\\.${component}-next-test\\.${component}$`,
  'u'
)

function isCiEnvironment(env) {
  for (const key of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI']) {
    const value = env[key]?.trim().toLowerCase()
    if (value && value !== '0' && value !== 'false') {
      return key
    }
  }
  return null
}

export function validateNextTestVersion(version, baseVersion) {
  const parts = typeof version === 'string' && nextTestVersionPattern.exec(version)
  if (!parts) throw new Error('Invalid LODY_NEXT_TEST_VERSION')
  if (Number(parts[3]) !== 0) throw new Error('LODY_NEXT_TEST_VERSION must have patch zero')
  if (baseVersion !== undefined && version.split('-')[0] !== nightlyVersionBase(baseVersion)) {
    throw new Error('LODY_NEXT_TEST_VERSION does not match the next minor version')
  }
  return version
}

/**
 * Resolves the local-only `Lody Next Test` build profile.
 * Refuses to resolve in CI or without explicit `LODY_LOCAL_TEST_BUILD=1`.
 */
export function resolveNextTestBuildProfile(env = process.env, baseVersion) {
  const ciVar = isCiEnvironment(env)
  if (ciVar) {
    throw new Error(
      `[next-test] Lody Next Test is local-only and cannot be built in CI (${ciVar} is set)`
    )
  }
  if (env.LODY_LOCAL_TEST_BUILD?.trim() !== '1') {
    throw new Error(
      '[next-test] Lody Next Test is local-only and requires explicit LODY_LOCAL_TEST_BUILD=1'
    )
  }
  const buildNumber = env.LODY_NEXT_TEST_BUILD_NUMBER ?? env.LODY_NIGHTLY_BUILD_NUMBER
  const sourceSha = env.LODY_SOURCE_SHA
  const builtAt = env.LODY_BUILD_TIMESTAMP
  const runId = env.LODY_BUILD_RUN_ID
  validateNightlyBuildIdentity({ buildNumber, sourceSha, builtAt, runId })
  const version = validateNextTestVersion(env.LODY_NEXT_TEST_VERSION, baseVersion)
  const number = Number(buildNumber)
  const nativeVersion = `${1 + Math.floor(number / 10000)}.${Math.floor(number / 100) % 100}.${number % 100}`
  return {
    channel: NEXT_TEST_CHANNEL,
    version,
    buildNumber,
    nativeVersion,
    sourceSha,
    builtAt,
    runId
  }
}

export function nextTestBuilderOverrides(profile, { linuxArtifactArch = 'x64' } = {}) {
  if (profile.channel !== NEXT_TEST_CHANNEL) return {}
  if (linuxArtifactArch !== 'arm64' && linuxArtifactArch !== 'x64') {
    throw new Error(
      `Next Test Linux artifact arch must be arm64 or x64, received ${JSON.stringify(linuxArtifactArch)}`
    )
  }
  const artifactName = 'LodyNextTest-${version}-${arch}.${ext}'
  const linuxArtifactName = `LodyNextTest-\${version}-${linuxArtifactArch}.\${ext}`
  return {
    appId: NEXT_TEST_IDENTITY.appId,
    productName: NEXT_TEST_IDENTITY.productName,
    buildVersion: profile.nativeVersion,
    extraMetadata: {
      name: NEXT_TEST_IDENTITY.packageName,
      desktopName: NEXT_TEST_IDENTITY.desktopName,
      lodyBuild: profile
    },
    protocols: [],
    publish: null,
    win: {
      executableName: NEXT_TEST_IDENTITY.winExecutableName,
      icon: fileURLToPath(new URL('./resources/icon-nightly-win.png', import.meta.url))
    },
    nsis: {
      artifactName: 'LodyNextTest-${version}-${arch}-setup.${ext}',
      shortcutName: NEXT_TEST_IDENTITY.productName,
      uninstallDisplayName: NEXT_TEST_IDENTITY.productName
    },
    mac: {
      artifactName,
      icon: 'resources/icon-nightly.png',
      extraFiles: [],
      notarize: false
    },
    dmg: { artifactName },
    linux: {
      executableName: NEXT_TEST_IDENTITY.linuxExecutableName,
      icon: 'resources/icon-nightly.png',
      desktop: { entry: { Name: NEXT_TEST_IDENTITY.productName } }
    },
    appImage: { artifactName: linuxArtifactName },
    deb: { artifactName: linuxArtifactName },
    snap: { artifactName: linuxArtifactName }
  }
}

function canonicalizePath(targetPath, fsImpl = fs) {
  let root = path.resolve(targetPath)
  const suffix = []
  while (!fsImpl.existsSync(root) && path.dirname(root) !== root) {
    suffix.push(path.basename(root))
    root = path.dirname(root)
  }
  const realRoot = fsImpl.existsSync(root) ? fsImpl.realpathSync(root) : root
  return path.join(realRoot, ...suffix.reverse())
}

function pathsOverlap(left, right) {
  const leftRel = path.relative(left, right)
  if (
    leftRel === '' ||
    (!leftRel.startsWith('..') && leftRel !== '..' && !path.isAbsolute(leftRel))
  ) {
    return true
  }
  const rightRel = path.relative(right, left)
  return (
    rightRel === '' ||
    (!rightRel.startsWith('..') && rightRel !== '..' && !path.isAbsolute(rightRel))
  )
}

function isInsideDotLodyPrefix(candidatePath, canonicalHome) {
  const rel = path.relative(canonicalHome, candidatePath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false
  const firstSegment = rel.split(path.sep)[0] ?? ''
  return firstSegment.toLowerCase().startsWith('.lody')
}

export function resolveNextTestIsolationPaths({
  homeDir = os.homedir(),
  appDataDir,
  env = process.env
}) {
  if (!homeDir?.trim() || !path.isAbsolute(homeDir)) {
    throw new Error('[next-test] isolation check failed: homeDir must be an absolute path')
  }
  if (!appDataDir?.trim() || !path.isAbsolute(appDataDir)) {
    throw new Error('[next-test] isolation check failed: appDataDir must be an absolute path')
  }
  const rawUserData = env.LODY_NEXT_TEST_USER_DATA_DIR?.trim()
  const userDataDir = rawUserData || path.join(appDataDir, NEXT_TEST_IDENTITY.userDataName)
  const rawDataDir = env.LODY_DATA_DIR?.trim()
  const dataDir = rawDataDir || path.join(appDataDir, NEXT_TEST_IDENTITY.dataDirName)
  const rawStateDir = env.XDG_STATE_HOME?.trim()
  const xdgStateDir = rawStateDir || path.join(dataDir, 'xdg-state')
  return { userDataDir, dataDir, xdgStateDir }
}

function readPlistXmlString(plistXml, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const match = new RegExp(`<key>${escaped}<\\/key>\\s*<string>([^<]*)<\\/string>`, 'u').exec(
    plistXml
  )
  return match ? match[1] : null
}

function plistHasKey(plistXml, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`<key>${escaped}<\\/key>`, 'u').test(plistXml)
}

export function assertNextTestInfoPlistIsolation(plistPath, { fsImpl = fs } = {}) {
  if (!plistPath || !fsImpl.existsSync(plistPath)) {
    throw new Error(
      `[next-test] isolation check failed: missing Info.plist at ${String(plistPath)}`
    )
  }
  const xml = fsImpl.readFileSync(plistPath, 'utf8')
  const bundleId = readPlistXmlString(xml, 'CFBundleIdentifier')
  if (bundleId !== NEXT_TEST_IDENTITY.appId) {
    throw new Error(
      `[next-test] isolation check failed: Info.plist CFBundleIdentifier=${JSON.stringify(bundleId)}, expected ${JSON.stringify(NEXT_TEST_IDENTITY.appId)}`
    )
  }
  const bundleName = readPlistXmlString(xml, 'CFBundleName')
  if (bundleName !== NEXT_TEST_IDENTITY.productName) {
    throw new Error(
      `[next-test] isolation check failed: Info.plist CFBundleName=${JSON.stringify(bundleName)}, expected ${JSON.stringify(NEXT_TEST_IDENTITY.productName)}`
    )
  }
  const displayName = readPlistXmlString(xml, 'CFBundleDisplayName')
  if (displayName !== null && displayName !== NEXT_TEST_IDENTITY.productName) {
    throw new Error(
      `[next-test] isolation check failed: Info.plist CFBundleDisplayName=${JSON.stringify(displayName)}, expected ${JSON.stringify(NEXT_TEST_IDENTITY.productName)}`
    )
  }
  if (plistHasKey(xml, 'CFBundleURLTypes')) {
    throw new Error(
      '[next-test] isolation check failed: Info.plist must not declare CFBundleURLTypes (must not register lody:// or any channel protocol)'
    )
  }
  if (plistHasKey(xml, 'SUFeedURL') || plistHasKey(xml, 'SUPublicEDKey')) {
    throw new Error(
      '[next-test] isolation check failed: Info.plist must not declare SUFeedURL or SUPublicEDKey (auto-update must be disabled)'
    )
  }
}

/**
 * Fail-closed runtime isolation gate for `Lody Next Test`.
 * Any missing or overlapping isolation property throws before any store, log,
 * socket, protocol handler, or OS Keychain item can be touched.
 */
export function assertNextTestRuntimeIsolation({
  appId,
  productName,
  appName,
  keychainServiceName,
  userDataDir,
  dataDir,
  homeDir,
  appDataDir,
  registeredProtocols,
  disableProtocolRegistration,
  useCloudDesktopExclusionLock,
  autoUpdateDisabled,
  platform = process.platform,
  isPackaged = false,
  infoPlistPath,
  fsImpl = fs
}) {
  if (appId !== NEXT_TEST_IDENTITY.appId || EXISTING_CHANNEL_APP_IDS.includes(appId)) {
    throw new Error(
      `[next-test] isolation check failed: appId=${JSON.stringify(appId)} must equal ${JSON.stringify(NEXT_TEST_IDENTITY.appId)}`
    )
  }
  if (
    productName !== NEXT_TEST_IDENTITY.productName ||
    EXISTING_CHANNEL_PRODUCT_NAMES.includes(productName)
  ) {
    throw new Error(
      `[next-test] isolation check failed: productName=${JSON.stringify(productName)} must equal ${JSON.stringify(NEXT_TEST_IDENTITY.productName)}`
    )
  }
  if (appName !== NEXT_TEST_IDENTITY.productName) {
    throw new Error(
      `[next-test] isolation check failed: runtime app.getName()=${JSON.stringify(appName)} must equal ${JSON.stringify(NEXT_TEST_IDENTITY.productName)} to isolate OS Keychain`
    )
  }
  const derivedKeychainService = `${appName} Safe Storage`
  if (
    keychainServiceName !== NEXT_TEST_IDENTITY.keychainServiceName ||
    derivedKeychainService !== NEXT_TEST_IDENTITY.keychainServiceName ||
    EXISTING_CHANNEL_KEYCHAIN_SERVICES.includes(keychainServiceName)
  ) {
    throw new Error(
      `[next-test] isolation check failed: keychainServiceName=${JSON.stringify(keychainServiceName)} must equal ${JSON.stringify(NEXT_TEST_IDENTITY.keychainServiceName)}`
    )
  }
  if (disableProtocolRegistration !== true) {
    throw new Error(
      '[next-test] isolation check failed: protocol registration must be disabled for Lody Next Test'
    )
  }
  if (!Array.isArray(registeredProtocols) || registeredProtocols.length > 0) {
    throw new Error(
      `[next-test] isolation check failed: registeredProtocols must be empty, received ${JSON.stringify(registeredProtocols)}`
    )
  }
  if (useCloudDesktopExclusionLock !== false) {
    throw new Error(
      '[next-test] isolation check failed: Lody Next Test must opt out of shared CLOUD_DESKTOP_LOCK'
    )
  }
  if (autoUpdateDisabled !== true) {
    throw new Error(
      '[next-test] isolation check failed: auto-update must be disabled for Lody Next Test'
    )
  }
  if (!homeDir || !path.isAbsolute(homeDir)) {
    throw new Error('[next-test] isolation check failed: homeDir must be an absolute path')
  }
  if (!appDataDir || !path.isAbsolute(appDataDir)) {
    throw new Error('[next-test] isolation check failed: appDataDir must be an absolute path')
  }
  if (!userDataDir || !path.isAbsolute(userDataDir)) {
    throw new Error('[next-test] isolation check failed: userDataDir must be an absolute path')
  }
  if (!dataDir || !path.isAbsolute(dataDir)) {
    throw new Error('[next-test] isolation check failed: dataDir must be an absolute path')
  }

  const canonicalHome = canonicalizePath(homeDir, fsImpl)
  const canonicalAppData = canonicalizePath(appDataDir, fsImpl)
  const canonicalUserData = canonicalizePath(userDataDir, fsImpl)
  const canonicalDataDir = canonicalizePath(dataDir, fsImpl)

  if (canonicalUserData === canonicalHome || canonicalDataDir === canonicalHome) {
    throw new Error('[next-test] isolation check failed: userDataDir/dataDir cannot equal HOME')
  }
  if (canonicalUserData === canonicalAppData || canonicalDataDir === canonicalAppData) {
    throw new Error('[next-test] isolation check failed: userDataDir/dataDir cannot equal appData')
  }
  if (pathsOverlap(canonicalUserData, canonicalDataDir)) {
    throw new Error(
      `[next-test] isolation check failed: userDataDir (${canonicalUserData}) and dataDir (${canonicalDataDir}) must not overlap`
    )
  }
  if (
    isInsideDotLodyPrefix(canonicalDataDir, canonicalHome) ||
    isInsideDotLodyPrefix(canonicalUserData, canonicalHome)
  ) {
    throw new Error(
      `[next-test] isolation check failed: Lody Next Test paths must not live under ~/.lody* (${canonicalDataDir}, ${canonicalUserData})`
    )
  }

  const forbiddenDirs = [
    ...EXISTING_CHANNEL_DATA_DIR_NAMES.map((name) =>
      canonicalizePath(path.join(canonicalHome, name), fsImpl)
    ),
    ...EXISTING_CHANNEL_USER_DATA_NAMES.map((name) =>
      canonicalizePath(path.join(canonicalAppData, name), fsImpl)
    )
  ]
  for (const forbidden of forbiddenDirs) {
    if (pathsOverlap(canonicalDataDir, forbidden) || pathsOverlap(canonicalUserData, forbidden)) {
      throw new Error(
        `[next-test] isolation check failed: path overlaps existing Lody channel directory ${forbidden}`
      )
    }
  }

  if (isPackaged && platform === 'darwin') {
    assertNextTestInfoPlistIsolation(infoPlistPath, { fsImpl })
  }
}

/**
 * Packaging-time artifact isolation verifier invoked from `eb-after-pack.mjs`.
 */
export function assertPackagedNextTestArtifactIsolation({
  appOutDir,
  resourcesDir,
  productFilename,
  platform,
  fsImpl = fs
}) {
  if (productFilename !== NEXT_TEST_IDENTITY.productName) {
    throw new Error(
      `[next-test] artifact check failed: productFilename=${JSON.stringify(productFilename)}, expected ${JSON.stringify(NEXT_TEST_IDENTITY.productName)}`
    )
  }
  const appUpdateYml = path.join(resourcesDir, 'app-update.yml')
  if (fsImpl.existsSync(appUpdateYml)) {
    throw new Error(
      `[next-test] artifact check failed: unexpected app-update.yml found at ${appUpdateYml}`
    )
  }
  if (platform === 'darwin' || platform === 'mas') {
    const appDir = path.join(appOutDir, `${productFilename}.app`)
    const plistPath = path.join(appDir, 'Contents', 'Info.plist')
    assertNextTestInfoPlistIsolation(plistPath, { fsImpl })
    const sparkleFramework = path.join(appDir, 'Contents', 'Frameworks', 'Sparkle.framework')
    if (fsImpl.existsSync(sparkleFramework)) {
      throw new Error(
        `[next-test] artifact check failed: unexpected Sparkle.framework in ${sparkleFramework}`
      )
    }
  }
}
