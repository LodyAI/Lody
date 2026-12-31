import type { SupervisorOwnership } from '@lody/cli-supervisor'
import type { LocalCliHostLease, LocalCliHostRecord } from '@lody/shared/node/local-cli-host-lease'
import { translateAppText } from '../app-language'

export type DesktopExecutionHost = {
  instanceId: string
  ownership: SupervisorOwnership
}

/** The desktop owns this lease for its lifetime; a Supervisor only borrows it. */
export function borrowDesktopExecutionHost(lease: LocalCliHostLease): DesktopExecutionHost {
  const { record } = lease
  if (record.pid !== process.pid || record.mode !== 'electron') {
    throw new Error('Desktop execution must use its own Electron Host lease')
  }
  return {
    instanceId: record.instanceId,
    ownership: {
      acquire: async (signal) => {
        signal.throwIfAborted()
        return { status: 'acquired' }
      },
      inspect: async () => record,
      // Restart, login changes and control-only mode stop Workers, not the app.
      // None of those operations may let a foreign Host acquire the endpoint.
      release: () => {}
    }
  }
}

/**
 * A Host whose endpoint refuses this desktop: on Windows, one started elevated
 * (Run as administrator, an admin SSH login) or by a service in another logon
 * session, whose default pipe DACL denies a non-elevated desktop.
 */
export function desktopHostAccessDeniedMessage(): string {
  return translateAppText('desktop.hostConflict.accessDenied.detail')
}

/** Startup dialog copy, in the product language main resolved for this launch. */
export function describeDesktopHostConflict(
  record: LocalCliHostRecord | null,
  accessDenied = false
): {
  message: string
  detail: string
} {
  if (accessDenied) {
    return {
      message: translateAppText('desktop.hostConflict.accessDenied.message'),
      detail: desktopHostAccessDeniedMessage()
    }
  }
  if (record?.mode === 'daemon') {
    return {
      message: translateAppText('desktop.hostConflict.daemon.message'),
      detail: translateAppText('desktop.hostConflict.daemon.detail')
    }
  }
  if (record?.mode === 'electron') {
    return {
      message: translateAppText('desktop.hostConflict.electron.message'),
      detail: translateAppText('desktop.hostConflict.electron.detail')
    }
  }
  return {
    message: translateAppText('desktop.hostConflict.unknown.message'),
    detail: translateAppText('desktop.hostConflict.unknown.detail')
  }
}
