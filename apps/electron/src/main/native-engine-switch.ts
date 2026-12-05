import {
  applyNativeEngineSwitch,
  nativeEngineSwitchEnv,
  nativeEngineSwitchPath,
  readNativeEngineSwitchState,
  resolveNativeEngineSwitch,
  writeNativeEngineRemote,
  writeNativeEngineSetting,
  type NativeEngineSwitch
} from '@lody/shared/node/native-engine-switch'
import { collectNativeEngineDiagnostics } from '@lody/shared/node/native-diagnostics'
import { existingNativeRepoConnection, nativeRepoDataDir } from '@lody/shared/node/native-repo'
import type { NativeEngineSwitchView } from '@lody/shared/electron-ipc'
import { isLocalPlatform, mainPlatformKind } from './platform'

let running: NativeEngineSwitch | undefined
/** The environment variables this launch started with; the next start sees the same. */
let launchEnv: NodeJS.ProcessEnv = {}

const statePath = () => nativeEngineSwitchPath(mainPlatformKind)

/**
 * Resolves the native engine switch once, before anything reads its flags. Main
 * and every daemon it launches keep this value until the app restarts; a change
 * takes effect on the next start, where turning it off takes the write-back path.
 */
export function initNativeEngineSwitch(): NativeEngineSwitch {
  if (!running) {
    launchEnv = {
      LODY_NATIVE_WORKSPACE_META: process.env.LODY_NATIVE_WORKSPACE_META,
      LODY_NATIVE_E2EE: process.env.LODY_NATIVE_E2EE
    }
    for (const name of Object.keys(launchEnv))
      if (launchEnv[name] === undefined) delete launchEnv[name]
    running = applyNativeEngineSwitch(process.env, statePath())
  }
  return running
}

/** The resolved switch for a daemon launch; overrides whatever its shell environment holds. */
export const nativeEngineDaemonEnv = (): NodeJS.ProcessEnv =>
  nativeEngineSwitchEnv(initNativeEngineSwitch())

export function nativeEngineSwitchView(): NativeEngineSwitchView {
  const current = initNativeEngineSwitch()
  const state = readNativeEngineSwitchState(statePath())
  const next = resolveNativeEngineSwitch(launchEnv, state)
  return {
    enabled: current.workspaceMeta || current.encrypted,
    source: current.source,
    setting: state.setting ?? null,
    remoteDisabled: state.remote?.disabled ?? null,
    nextSource: next.source,
    restartRequired:
      next.workspaceMeta !== current.workspaceMeta || next.encrypted !== current.encrypted
  }
}

export function setNativeEngineSetting(enabled: boolean): NativeEngineSwitchView {
  writeNativeEngineSetting(statePath(), enabled)
  return nativeEngineSwitchView()
}

/**
 * Caches the remote switch a signed-in cloud window received, for this and
 * offline starts. It applies on the next start like the setting. Local builds
 * make no product-cloud requests and have no remote switch.
 */
export function recordNativeEngineRemote(disabled: boolean): NativeEngineSwitchView {
  if (isLocalPlatform()) return nativeEngineSwitchView()
  const cached = readNativeEngineSwitchState(statePath()).remote
  if (cached?.disabled !== disabled) writeNativeEngineRemote(statePath(), disabled)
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
