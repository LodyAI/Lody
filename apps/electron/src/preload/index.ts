import { contextBridge, webUtils } from 'electron'
import { ipcBridge } from './ipc-bridge'
import { setupRenderer } from '@better-auth/electron/preload'
import os from 'node:os'
import { readPreferredSystemLanguagesArgument } from '../system-language-argument'
import { createBootProfiler, type BootProfilerBridge } from './boot-profiler'
import { E2EE_CLIENT_LOSS_PROBE } from '@lody/shared/electron-ipc'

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

const webUtilsBridge = {
  getPathForFile: (file: File) => webUtils.getPathForFile(file)
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('__LODY_ELECTRON__', true)
    contextBridge.exposeInMainWorld('__LODY_PLATFORM__', platformInfo)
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
