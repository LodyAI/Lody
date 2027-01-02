import { app } from 'electron'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { getInstallationProfile } from '@lody/shared/node/installation-profile'
import { desktopInstallationProfile, isLocalPlatform } from './platform'
import {
  NEXT_TEST_CHANNEL,
  assertNextTestRuntimeIsolation,
  resolveNextTestIsolationPaths
} from '../../next-test-identity.mjs'
import { installDesktopLog } from './desktop-log'
import { enableRendererHangStacks } from './renderer-hang-diagnostics'
import { registerLocalFileResourceScheme } from './services/local-file-resource-protocol'
import { initialDevbarControl } from './services/devbar/control'
import { resolveProcessMainWindowRuntimePolicy } from './window-runtime-policy'

if (
  process.platform === 'darwin' &&
  resolveProcessMainWindowRuntimePolicy(app.isPackaged).suppressAppActivation
) {
  app.dock?.hide()
  app.setActivationPolicy?.('prohibited')
}

if (
  process.platform === 'darwin' &&
  !app.isPackaged &&
  process.env['LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE'] === '1'
) {
  app.commandLine.appendSwitch('use-mock-keychain')
}

// This module must be the first main entry import: auth/onboarding modules open
// stores during module evaluation, before index.ts's own statements execute.
declare const __LODY_NEXT_BUILD__: boolean
declare const __LODY_NEXT_CLOUD_BUILD__: boolean
const isNextBuild = typeof __LODY_NEXT_BUILD__ !== 'undefined' && __LODY_NEXT_BUILD__ === true
const isNextCloudBuild =
  typeof __LODY_NEXT_CLOUD_BUILD__ !== 'undefined' && __LODY_NEXT_CLOUD_BUILD__ === true
if (isNextCloudBuild && !isNextBuild) {
  throw new Error('The Electron cloud Next build requires __LODY_NEXT_BUILD__')
}
if (isNextBuild !== (process.env.LODY_NEXT?.trim() === '1')) {
  throw new Error('The Electron build and launch environment must agree on LODY_NEXT=1')
}

if (isNextBuild) {
  // Check before setting up logging or evaluating modules that open stores.
  const data = process.env.LODY_DATA_DIR?.trim() ?? ''
  const profile = process.env.LODY_ELECTRON_USER_DATA_DIR?.trim() ?? ''
  const platformMatches = isNextCloudBuild ? !isLocalPlatform() : isLocalPlatform()
  if (app.isPackaged || !platformMatches || !isAbsolute(data) || !isAbsolute(profile)) {
    throw new Error(
      `LODY_NEXT=1 requires an unpackaged ${isNextCloudBuild ? 'cloud' : 'local'} build with separate LODY_DATA_DIR and LODY_ELECTRON_USER_DATA_DIR`
    )
  }
  // Also resolve a newly created profile under an existing symlink.
  function canonical(path: string): string {
    let root = resolve(path)
    const rest: string[] = []
    while (!existsSync(root) && dirname(root) !== root) {
      rest.push(basename(root))
      root = dirname(root)
    }
    return join(realpathSync(root), ...rest.reverse())
  }
  const ordinary = (['local', 'cloud'] as const).flatMap((kind) => {
    const install = getInstallationProfile(kind)
    return [
      canonical(join(app.getPath('home'), install.dataDirectoryName)),
      canonical(join(app.getPath('appData'), install.desktopProductName))
    ]
  })
  ordinary.push(canonical(join(app.getPath('appData'), 'Lody Nightly')))
  function inside(path: string, root: string) {
    const fromRoot = relative(root, path)
    return fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot)
  }
  const overlap = (a: string, b: string) => inside(a, b) || inside(b, a)
  const nextData = canonical(data)
  const nextProfile = canonical(profile)
  if (
    overlap(nextData, nextProfile) ||
    ordinary.some((dir) => overlap(nextData, dir) || overlap(nextProfile, dir))
  ) {
    throw new Error('LODY_NEXT=1 cannot share the regular Lody data or profile directories')
  }
  mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  app.setPath('sessionData', profile)
} else if (desktopInstallationProfile.releaseChannel === NEXT_TEST_CHANNEL) {
  try {
    const homeDir = app.getPath('home')
    const appDataDir = app.getPath('appData')
    const { userDataDir, dataDir, xdgStateDir } = resolveNextTestIsolationPaths({
      homeDir,
      appDataDir,
      env: process.env
    })
    app.setName(desktopInstallationProfile.desktopProductName)
    const infoPlistPath =
      app.isPackaged && process.platform === 'darwin'
        ? resolve(dirname(process.execPath), '../Info.plist')
        : undefined
    assertNextTestRuntimeIsolation({
      appId: desktopInstallationProfile.desktopAppId,
      productName: desktopInstallationProfile.desktopProductName,
      appName: app.getName(),
      keychainServiceName: desktopInstallationProfile.desktopKeychainServiceName,
      userDataDir,
      dataDir,
      homeDir,
      appDataDir,
      registeredProtocols: desktopInstallationProfile.registeredProtocols,
      disableProtocolRegistration: desktopInstallationProfile.disableProtocolRegistration,
      useCloudDesktopExclusionLock: desktopInstallationProfile.useCloudDesktopExclusionLock,
      autoUpdateDisabled: desktopInstallationProfile.autoUpdateDisabled,
      platform: process.platform,
      isPackaged: app.isPackaged,
      infoPlistPath
    })
    mkdirSync(userDataDir, { recursive: true })
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    mkdirSync(xdgStateDir, { recursive: true, mode: 0o700 })
    app.setPath('userData', userDataDir)
    app.setPath('sessionData', userDataDir)
    app.setAppLogsPath?.(join(userDataDir, 'logs'))
    process.env.LODY_DATA_DIR = dataDir
    process.env.XDG_STATE_HOME = xdgStateDir
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[next-test] Refusing to start: ${message}`)
    if (app.isPackaged) {
      app.exit(1)
    }
    throw error
  }
} else if (!app.isPackaged && process.env.LODY_ELECTRON_USER_DATA_DIR?.trim()) {
  const userData = resolve(process.env.LODY_ELECTRON_USER_DATA_DIR.trim())
  mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
} else if (desktopInstallationProfile.desktopUserDataName) {
  app.setName(desktopInstallationProfile.desktopProductName)
  const userData = join(app.getPath('appData'), desktopInstallationProfile.desktopUserDataName)
  mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
  app.setPath('sessionData', userData)
}

// After userData is final and before anything else can fail, so startup
// failures and the rest of this process's life reach the daily log.
installDesktopLog()

// On Linux, Electron/Chromium auto-detects the keyring backend for GNOME and KDE
// desktops, but falls back to basic-text (unencrypted) on other desktops like
// Sway, Hyprland, Niri, etc. — even when gnome-keyring-daemon is running and the
// org.freedesktop.secrets D-Bus service is available.
// Default to gnome-libsecret only when no --password-store flag was explicitly
// provided AND the desktop is not one Chromium already handles.
// Chromium auto-selects gnome-libsecret for: GNOME, Unity, Cinnamon, XFCE,
// Pantheon, Deepin, UKUI; and kwallet for KDE.
if (
  process.platform === 'linux' &&
  !process.argv.some((arg) => arg.startsWith('--password-store'))
) {
  const desktop = (process.env.XDG_CURRENT_DESKTOP ?? '').toUpperCase()
  const chromiumHandled = [
    'GNOME',
    'KDE',
    'UNITY',
    'CINNAMON',
    'XFCE',
    'PANTHEON',
    'DEEPIN',
    'UKUI'
  ]
  const isAutoDetected = chromiumHandled.some((d) => desktop.includes(d))
  if (!isAutoDetected) {
    app.commandLine.appendSwitch('password-store', 'gnome-libsecret')
  }
}

enableRendererHangStacks()
if (initialDevbarControl(process.env.LODY_DEVBAR).enabled) {
  app.commandLine.appendSwitch('enable-precise-memory-info')
}
registerLocalFileResourceScheme()

app.setName(desktopInstallationProfile.desktopProductName)
if (process.platform === 'linux') {
  // KDE resolves task-manager icons through the desktop file whose basename
  // matches the Wayland app_id / X11 WM_CLASS. Keep this dynamic because the
  // cloud and local desktop compositions intentionally use different IDs.
  // Electron 39 implements this API, but its bundled declaration omits it.
  const linuxApp = app as typeof app & { setDesktopName(name: string): void }
  linuxApp.setDesktopName(`${desktopInstallationProfile.desktopAppId}.desktop`)
}
