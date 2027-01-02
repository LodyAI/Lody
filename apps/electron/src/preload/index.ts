import { contextBridge, webUtils } from 'electron'
import { ipcBridge } from './ipc-bridge'
import { setupRenderer } from '@better-auth/electron/preload'
import os from 'node:os'
import { readPreferredSystemLanguagesArgument } from '../system-language-argument'
import { createBootProfiler, type BootProfilerBridge } from './boot-profiler'
import {
  DESKTOP_SIGNED_IN_ARGUMENT,
  E2EE_CLIENT_LOSS_PROBE,
  LOCAL_WORKSPACES_ARGUMENT
} from '@lody/shared/electron-ipc'

setupRenderer()

const platformInfo = {
  os: process.platform,
  osVersion: process.getSystemVersion(),
  architecture: process.arch,
  electronVersion: process.versions.electron,
  chromiumVersion: process.versions.chrome,
  homeDir: os.homedir(),
  machineName: os.hostname(),
  preferredSystemLanguages: readPreferredSystemLanguagesArgument(process.argv)
}

const bootProfiler = process.env['LODY_E2E_BOOT_PROFILE'] === '1' ? createBootProfiler() : null
// Set only when main registered the E2E client-loss probe for this window.
const clientLossProbe =
  process.argv.includes(E2EE_CLIENT_LOSS_PROBE.argument) && process.env['LODY_E2E'] === '1'

if (process.argv.includes('--lody-enable-roost-default')) {
  try {
    if (window.localStorage.getItem('lody-roost-history-enabled') === null) {
      if (window.localStorage.getItem('lody-developer-mode-enabled') === null) {
        window.localStorage.setItem('lody-developer-mode-enabled', 'true')
      }
      window.localStorage.setItem('lody-roost-history-enabled', 'true')
    }
  } catch {
    // Ignore origins without localStorage access.
  }
}

// Unpackaged demo mode: pre-enable Developer + Bot mode flags before React modules
// read localStorage via atomWithStorage(..., { getOnInit: true }).
if (process.env['LODY_E2E'] === '1' && process.env['LODY_DEMO_ENABLE_BOT_MODE'] === '1') {
  try {
    window.localStorage.setItem('lody-developer-mode-enabled', 'true')
    window.localStorage.setItem('lody-bot-mode-beta-enabled', 'true')
  } catch {
    // Ignore storage errors on non-storage origins
  }
}

const webUtilsBridge = {
  getPathForFile: (file: File) => webUtils.getPathForFile(file)
}

if (process.contextIsolated) {
  try {
    if (import.meta.env.VITE_LODY_PLATFORM === 'cloud') {
      const prefix = '--lody-cloud-endpoints='
      const argument = process.argv.findLast((value) => value.startsWith(prefix))
      if (!argument) throw new Error('Missing main-supplied cloud endpoints')
      contextBridge.exposeInMainWorld(
        '__LODY_CLOUD_ENDPOINTS__',
        JSON.parse(decodeURIComponent(argument.slice(prefix.length)))
      )
    }
    contextBridge.exposeInMainWorld('__LODY_ELECTRON__', true)
    contextBridge.exposeInMainWorld('__LODY_PLATFORM__', platformInfo)
    if (process.argv.includes(LOCAL_WORKSPACES_ARGUMENT)) {
      contextBridge.exposeInMainWorld('__LODY_LOCAL_WORKSPACES__', true)
    }
    if (process.argv.includes(DESKTOP_SIGNED_IN_ARGUMENT)) {
      contextBridge.exposeInMainWorld('__LODY_DESKTOP_SIGNED_IN__', true)
    }
    if (process.argv.includes('--lody-manual-login-callback')) {
      contextBridge.exposeInMainWorld('__LODY_MANUAL_LOGIN_CALLBACK__', true)
    }
    contextBridge.exposeInMainWorld('__LODY_WEB_UTILS__', webUtilsBridge)
    if (bootProfiler) contextBridge.exposeInMainWorld('__LODY_E2E_BOOT__', bootProfiler)
    if (clientLossProbe) {
      contextBridge.exposeInMainWorld('__LODY_E2E__', true)
      contextBridge.exposeInMainWorld('__LODY_E2E_CLIENT_LOSS__', true)
    }
    contextBridge.exposeInMainWorld('ipc', ipcBridge)
  } catch (error) {
    console.error(error)
  }
} else {
  const legacyWindow = window as typeof window & { __LODY_E2E_BOOT__?: BootProfilerBridge }
  // @ts-ignore (define in dts)
  window.__LODY_ELECTRON__ = true
  // @ts-ignore (define in dts)
  window.__LODY_PLATFORM__ = platformInfo
  // @ts-ignore (define in dts)
  window.__LODY_WEB_UTILS__ = webUtilsBridge
  if (bootProfiler) legacyWindow.__LODY_E2E_BOOT__ = bootProfiler
  if (clientLossProbe) {
    ;(window as { __LODY_E2E__?: true }).__LODY_E2E__ = true
    ;(window as { __LODY_E2E_CLIENT_LOSS__?: true }).__LODY_E2E_CLIENT_LOSS__ = true
  }
  // @ts-ignore (define in dts)
  window.ipc = ipcBridge
}
