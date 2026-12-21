import type { IpcServices } from '@lody/components/lib/electron-ipc-client'
import type { LocalE2eeRepairWizardStep } from '../../shared/rust-e2ee-incompatibility'

export type RepairWizardIpc = {
  cli: Pick<IpcServices['cli'], 'getState' | 'resetIncompatibleLocalE2ee'>
  e2ee: Pick<
    IpcServices['e2ee'],
    'status' | 'open' | 'close' | 'resetLocalAgent' | 'prepareLocalAgent' | 'admitLocalAgent'
  >
}

export type ResetAndPrepareOutcome =
  | {
      outcome: 'confirm_pair'
      pairingSessionId: string
      protection: 'os-keystore' | 'file'
      openedForRepair: boolean
    }
  | {
      outcome: 'reset_only_done'
      openedForRepair: boolean
    }

const DESKTOP_CREDENTIAL_UNAVAILABLE_CODES = new Set([
  'e2ee_not_open',
  'e2ee_missing-binding',
  'e2ee_identity-lost',
  'e2ee_corrupt',
  'e2ee_account_unavailable',
  'e2ee_account_mismatch'
])

// Desktop IPC rejections arrive as "Error invoking remote method '<channel>': Error: <code>".
const IPC_ERROR_PREFIX = /^Error invoking remote method '[^']+': Error: /
const IPC_E2EE_CODE = /^(?:Error invoking remote method '[^']+': Error: )?(e2ee_[\w-]+)$/

export function readRepairErrorCode(error: unknown): string {
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('e2ee_')
  ) {
    return error.code
  }
  const raw =
    error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : ''
  if (raw) {
    const matched = IPC_E2EE_CODE.exec(raw)
    if (matched?.[1]) return matched[1]
    const stripped = raw.replace(IPC_ERROR_PREFIX, '').trim()
    if (stripped) return stripped
  }
  return 'e2ee_local_agent_unavailable'
}

/**
 * Archive the incompatible local binding and prepare fresh agent keys when a desktop credential exists.
 * Falls back to CLI-only reset when no unlocked desktop credential is available to issue an admit.
 */
export async function runIncompatibleE2eeResetAndPrepare(input: {
  workspaceId: string
  resetId: string
  ipc: RepairWizardIpc
}): Promise<ResetAndPrepareOutcome> {
  const { workspaceId, resetId, ipc } = input
  let openedForRepair = false
  let hasDeviceCredential = false

  try {
    const status = await ipc.e2ee.status(workspaceId)
    hasDeviceCredential = status.hasDeviceCredential === true
  } catch (statusError) {
    const code = readRepairErrorCode(statusError)
    if (code === 'e2ee_not_open' || code === 'e2ee_host_operation_failed') {
      try {
        const openedStatus = await ipc.e2ee.open(workspaceId)
        openedForRepair = true
        hasDeviceCredential = openedStatus.hasDeviceCredential === true
      } catch (openError) {
        const openCode = readRepairErrorCode(openError)
        if (openCode === 'e2ee_host_operation_failed' && code === 'e2ee_host_operation_failed') {
          throw statusError
        }
        if (!DESKTOP_CREDENTIAL_UNAVAILABLE_CODES.has(openCode)) {
          throw openError
        }
      }
    } else if (!DESKTOP_CREDENTIAL_UNAVAILABLE_CODES.has(code)) {
      throw statusError
    }
  }

  try {
    let resetHandled = false
    if (hasDeviceCredential) {
      try {
        await ipc.e2ee.resetLocalAgent({ workspaceId, resetId, confirm: true })
        resetHandled = true
      } catch (resetError) {
        const code = readRepairErrorCode(resetError)
        if (!DESKTOP_CREDENTIAL_UNAVAILABLE_CODES.has(code)) {
          throw resetError
        }
        hasDeviceCredential = false
      }
    }

    if (!resetHandled) {
      await ipc.cli.resetIncompatibleLocalE2ee({ workspaceId, resetId })
      return { outcome: 'reset_only_done', openedForRepair }
    }

    const material = await ipc.e2ee.prepareLocalAgent(workspaceId)
    return {
      outcome: 'confirm_pair',
      pairingSessionId: material.pairingSessionId,
      protection: material.protection,
      openedForRepair
    }
  } catch (error) {
    if (openedForRepair) {
      await ipc.e2ee.close(workspaceId).catch(() => {})
    }
    throw error
  }
}

/**
 * Admit the newly prepared local agent into the workspace ledger and refresh CLI runtime state.
 */
export async function runIncompatibleE2eeAdmit(input: {
  workspaceId: string
  pairingSessionId: string
  ipc: RepairWizardIpc
}): Promise<{ outcome: 'done' | 'waiting_keys' }> {
  const { workspaceId, pairingSessionId, ipc } = input
  const result = await ipc.e2ee.admitLocalAgent(workspaceId, pairingSessionId)
  await ipc.cli.getState().catch(() => null)
  return { outcome: result.ready ? 'done' : 'waiting_keys' }
}

/** Locale keys (`locales/*.json`) for the wizard's buttons and labels. */
export const REPAIR_WIZARD_ACTION_KEYS = {
  workspaceLabel: 'desktop.e2eeRepair.workspaceLabel',
  later: 'desktop.e2eeRepair.action.later',
  cancel: 'desktop.e2eeRepair.action.cancel',
  resetAndRepair: 'desktop.e2eeRepair.action.resetAndRepair',
  confirmAndPair: 'desktop.e2eeRepair.action.confirmAndPair',
  checkStatus: 'desktop.e2eeRepair.action.checkStatus',
  tryAgain: 'desktop.e2eeRepair.action.tryAgain',
  done: 'desktop.e2eeRepair.action.done'
} as const

/** The heading for a wizard step. */
export function repairWizardTitleKey(step: LocalE2eeRepairWizardStep): string {
  switch (step) {
    case 'resetting':
      return 'desktop.e2eeRepair.title.resetting'
    case 'confirm_pair':
      return 'desktop.e2eeRepair.title.confirm'
    case 'pairing':
      return 'desktop.e2eeRepair.title.pairing'
    case 'waiting_keys':
      return 'desktop.e2eeRepair.title.waiting'
    case 'reset_only_done':
      return 'desktop.e2eeRepair.title.resetOnly'
    case 'done':
      return 'desktop.e2eeRepair.title.done'
    case 'error':
      return 'desktop.e2eeRepair.title.error'
    default:
      return 'desktop.e2eeRepair.title.detected'
  }
}

/** The sentences under the heading, in order; file custody adds its notice. */
export function repairWizardDescriptionKeys(
  step: LocalE2eeRepairWizardStep,
  protection: 'os-keystore' | 'file' | null
): string[] {
  switch (step) {
    case 'resetting':
      return ['desktop.e2eeRepair.description.resetting']
    case 'confirm_pair':
      return protection === 'file'
        ? [
            'desktop.e2eeRepair.description.confirm',
            'desktop.e2eeRepair.description.fileProtection'
          ]
        : ['desktop.e2eeRepair.description.confirm']
    case 'pairing':
      return ['desktop.e2eeRepair.description.pairing']
    case 'waiting_keys':
      return ['desktop.e2eeRepair.description.waiting']
    case 'reset_only_done':
      return ['desktop.e2eeRepair.description.resetOnly']
    case 'done':
      return ['desktop.e2eeRepair.description.done']
    default:
      return ['desktop.e2eeRepair.description.detected']
  }
}

/**
 * Map desktop/daemon repair error codes to the locale key of concise user-facing guidance.
 */
export function repairWizardErrorKey(errorCode: string | null): string {
  switch (errorCode) {
    case 'e2ee_account_unavailable':
    case 'e2ee_account_mismatch':
      return 'desktop.e2eeRepair.error.accountUnavailable'
    case 'e2ee_local_agent_pending':
      return 'desktop.e2eeRepair.error.localAgentPending'
    case 'e2ee_custody_locked':
      return 'desktop.e2eeRepair.error.custodyLocked'
    case 'e2ee_storage':
      return 'desktop.e2eeRepair.error.storage'
    case 'e2ee_permissions':
    case 'e2ee_machine_permissions':
      return 'desktop.e2eeRepair.error.permissions'
    case 'e2ee_upgrade-required':
      return 'desktop.e2eeRepair.error.upgradeRequired'
    case 'e2ee_conflict':
      return 'desktop.e2eeRepair.error.conflict'
    case 'e2ee_machine_binding_conflict':
    case 'e2ee_binding_conflict':
      return 'desktop.e2eeRepair.error.bindingConflict'
    case 'e2ee_local_agent_unavailable':
    default:
      return 'desktop.e2eeRepair.error.localAgentUnavailable'
  }
}
