import type { AppServerBridgeRecoveryEvent } from '@lody/shared/electron-ipc'
import type { IpcServices } from '@lody/components/lib/electron-ipc-client'

export type AppServerRecoveryBannerAction = 'idle' | 'retrying' | 'restarting'
export type AppServerRecoveryBannerError = 'retry_failed' | 'relaunch_cancelled' | 'relaunch_failed'

export interface AppServerRecoveryBannerState {
  readonly recovery: AppServerBridgeRecoveryEvent | null
  readonly action: AppServerRecoveryBannerAction
  readonly error: AppServerRecoveryBannerError | null
}

export type RecoveryBannerIpc = {
  app: Pick<
    IpcServices['app'],
    'getAppServerBridgeStatus' | 'retryAppServerBridgeRecovery' | 'relaunchForAppServerCutover'
  >
}

export function createInitialRecoveryBannerState(): AppServerRecoveryBannerState {
  return {
    recovery: null,
    action: 'idle',
    error: null
  }
}

export function reconcileRecoveryBannerState(
  current: AppServerRecoveryBannerState,
  nextRecovery: AppServerBridgeRecoveryEvent | null
): AppServerRecoveryBannerState {
  if (!nextRecovery) {
    return createInitialRecoveryBannerState()
  }
  return {
    recovery: nextRecovery,
    action: current.action === 'retrying' ? 'idle' : current.action,
    error: current.error
  }
}

export async function runAppServerRecoveryRetry(
  ipc: Pick<RecoveryBannerIpc, 'app'>
): Promise<{ ok: true } | { ok: false; error: 'retry_failed' }> {
  try {
    const result = await ipc.app.retryAppServerBridgeRecovery()
    if (result?.ok) {
      return { ok: true }
    }
    return { ok: false, error: 'retry_failed' }
  } catch {
    return { ok: false, error: 'retry_failed' }
  }
}

export async function runAppServerRecoveryRestart(
  ipc: Pick<RecoveryBannerIpc, 'app'>
): Promise<{ ok: true } | { ok: false; error: 'relaunch_cancelled' | 'relaunch_failed' }> {
  try {
    const outcome = await ipc.app.relaunchForAppServerCutover()
    if (outcome === 'quitting') {
      return { ok: true }
    }
    return { ok: false, error: 'relaunch_cancelled' }
  } catch {
    return { ok: false, error: 'relaunch_failed' }
  }
}

export const RECOVERY_BANNER_KEYS = {
  title: 'desktop.appServerRecovery.title',
  descriptionCrashLoop: 'desktop.appServerRecovery.description.crashLoop',
  descriptionFatal: 'desktop.appServerRecovery.description.fatal',
  retry: 'desktop.appServerRecovery.action.retry',
  retrying: 'desktop.appServerRecovery.action.retrying',
  restart: 'desktop.appServerRecovery.action.restart',
  restarting: 'desktop.appServerRecovery.action.restarting',
  errorRetryFailed: 'desktop.appServerRecovery.error.retryFailed',
  errorRelaunchCancelled: 'desktop.appServerRecovery.error.relaunchCancelled',
  errorRelaunchFailed: 'desktop.appServerRecovery.error.relaunchFailed'
} as const

export function recoveryBannerDescriptionKey(recovery: AppServerBridgeRecoveryEvent): string {
  return recovery.fatal
    ? RECOVERY_BANNER_KEYS.descriptionFatal
    : RECOVERY_BANNER_KEYS.descriptionCrashLoop
}

export function recoveryBannerErrorKey(error: AppServerRecoveryBannerError): string {
  switch (error) {
    case 'retry_failed':
      return RECOVERY_BANNER_KEYS.errorRetryFailed
    case 'relaunch_cancelled':
      return RECOVERY_BANNER_KEYS.errorRelaunchCancelled
    case 'relaunch_failed':
      return RECOVERY_BANNER_KEYS.errorRelaunchFailed
  }
}
