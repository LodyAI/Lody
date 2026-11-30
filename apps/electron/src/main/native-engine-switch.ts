import {
  applyNativeEngineSwitch,
  nativeEngineSwitchEnv,
  nativeEngineSwitchPath,
  readNativeEngineSwitchState,
  resolveNativeEngineSwitch,
  writeNativeEngineSetting,
  type NativeEngineSwitch
} from '@lody/shared/node/native-engine-switch'
import type { NativeEngineSwitchView } from '@lody/shared/electron-ipc'
import { mainPlatformKind } from './platform'

let running: NativeEngineSwitch | undefined

const statePath = () => nativeEngineSwitchPath(mainPlatformKind)

/**
 * Resolves the native engine switch once, before anything reads its flags. Main
 * and every daemon it launches keep this value until the app restarts; a change
 * takes effect on the next start, where turning it off takes the write-back path.
 */
export function initNativeEngineSwitch(): NativeEngineSwitch {
  running ??= applyNativeEngineSwitch(process.env, statePath())
  return running
}

/** The resolved switch for a daemon launch; overrides whatever its shell environment holds. */
export const nativeEngineDaemonEnv = (): NodeJS.ProcessEnv =>
  nativeEngineSwitchEnv(initNativeEngineSwitch())

export function nativeEngineSwitchView(): NativeEngineSwitchView {
  const current = initNativeEngineSwitch()
  const state = readNativeEngineSwitchState(statePath())
  // The environment is fixed for this installation's launches; only the setting can change.
  const next = current.source === 'environment' ? current : resolveNativeEngineSwitch({}, state)
  return {
    enabled: current.workspaceMeta || current.encrypted,
    source: current.source,
    setting: state.setting ?? null,
    restartRequired:
      next.workspaceMeta !== current.workspaceMeta || next.encrypted !== current.encrypted
  }
}

export function setNativeEngineSetting(enabled: boolean): NativeEngineSwitchView {
  writeNativeEngineSetting(statePath(), enabled)
  return nativeEngineSwitchView()
}
