import {
  NATIVE_ENGINE_SOURCE_ENV,
  applyNativeEngineSwitch,
  nativeEngineSwitchEnv,
  nativeEngineSwitchPath,
  readNativeEngineSwitchState,
  resolveNativeEngineSwitch,
  writeNativeEngineSetting,
  type NativeEngineSwitch,
  type NativeEngineSwitchOptions
} from '@lody/shared/node/native-engine-switch'
import { collectNativeEngineDiagnostics } from '@lody/shared/node/native-diagnostics'
import { existingNativeRepoConnection, nativeRepoDataDir } from '@lody/shared/node/native-repo'
import type { NativeEngineSwitchView } from '@lody/shared/electron-ipc'
import { desktopInstallationProfile, isLocalPlatform, mainPlatformKind } from './platform'

const NATIVE_ENGINE_ENV_KEYS = [
  'LODY_NATIVE_WORKSPACE_META',
  'LODY_NATIVE_E2EE',
  NATIVE_ENGINE_SOURCE_ENV
] as const

let running: NativeEngineSwitch | undefined
/** The environment variables this launch started with; the next start sees the same. */
let launchEnv: NodeJS.ProcessEnv = {}
let launchEnvCaptured = false

const statePath = () => nativeEngineSwitchPath(mainPlatformKind)
const NIGHTLY_NATIVE_ENGINE_ENABLED = false
const switchOptions = (): Required<NativeEngineSwitchOptions> => {
  const enabled =
    NIGHTLY_NATIVE_ENGINE_ENABLED && desktopInstallationProfile.releaseChannel === 'nightly'
  return { settingEnables: enabled, defaultEnabled: enabled }
}

/**
 * Resolves the native engine switch once, before anything reads its flags. Main
 * and every daemon it launches keep this value until the app restarts; a change
 * takes effect on the next start. Cloud workspaces resume legacy sync directly.
 */
export function initNativeEngineSwitch(): NativeEngineSwitch {
  if (!running) {
    launchEnv = {
      LODY_NATIVE_WORKSPACE_META: process.env.LODY_NATIVE_WORKSPACE_META,
      LODY_NATIVE_E2EE: process.env.LODY_NATIVE_E2EE,
      [NATIVE_ENGINE_SOURCE_ENV]: process.env[NATIVE_ENGINE_SOURCE_ENV]
    }
    for (const name of Object.keys(launchEnv))
      if (launchEnv[name] === undefined) delete launchEnv[name]
    launchEnvCaptured = true
    running = applyNativeEngineSwitch(process.env, statePath(), switchOptions())
  }
  return running
}

export function restoreNativeEngineLaunchEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (!launchEnvCaptured) return
  for (const name of NATIVE_ENGINE_ENV_KEYS) {
    if (launchEnv[name] === undefined) delete env[name]
    else env[name] = launchEnv[name]
  }
}

/** The resolved switch for a daemon launch; overrides whatever its shell environment holds. */
export const nativeEngineDaemonEnv = (): NodeJS.ProcessEnv =>
  nativeEngineSwitchEnv(initNativeEngineSwitch())

export function nativeEngineSwitchView(): NativeEngineSwitchView {
  const current = initNativeEngineSwitch()
  const state = readNativeEngineSwitchState(statePath())
  const options = switchOptions()
  const next = resolveNativeEngineSwitch(launchEnv, state, options)
  return {
    enabled: current.workspaceMeta || current.encrypted,
    source: current.source,
    setting: state.setting ?? null,
    settingAvailable: options.settingEnables,
    nextSource: next.source,
    restartRequired:
      next.workspaceMeta !== current.workspaceMeta || next.encrypted !== current.encrypted
  }
}

export function setNativeEngineSetting(enabled: boolean): NativeEngineSwitchView {
  if (!switchOptions().settingEnables) return nativeEngineSwitchView()
  writeNativeEngineSetting(statePath(), enabled)
  return nativeEngineSwitchView()
}

/**
 * Native engine diagnostics for one workspace's bug report: counts, minutes ago
 * and states from the connection main already holds; never starts a host.
 */
export async function collectDesktopNativeDiagnostics(workspaceId: string) {
  const dataDir = nativeRepoDataDir(isLocalPlatform() ? 'local' : 'cloud')
  const connection = await existingNativeRepoConnection(dataDir)?.catch(() => undefined)
  return collectNativeEngineDiagnostics({
    switch: initNativeEngineSwitch(),
    dataDir,
    workspaceId,
    ...(connection ? { client: connection.client } : {})
  })
}
