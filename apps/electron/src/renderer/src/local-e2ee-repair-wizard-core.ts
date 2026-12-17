import type { IpcServices } from '@lody/components/lib/electron-ipc-client'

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
  'e2ee_conflict',
  'e2ee_account_unavailable',
  'e2ee_account_mismatch'
])

export function readRepairErrorCode(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (typeof error === 'string' && error.trim()) return error.trim()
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
    if (code === 'e2ee_not_open') {
      try {
        const openedStatus = await ipc.e2ee.open(workspaceId)
        openedForRepair = true
        hasDeviceCredential = openedStatus.hasDeviceCredential === true
      } catch (openError) {
        const openCode = readRepairErrorCode(openError)
        if (!DESKTOP_CREDENTIAL_UNAVAILABLE_CODES.has(openCode)) {
          throw openError
        }
      }
    } else if (!DESKTOP_CREDENTIAL_UNAVAILABLE_CODES.has(code)) {
      throw statusError
    }
  }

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

/**
 * Map desktop/daemon repair error codes to concise user-facing guidance.
 */
export function formatRepairWizardError(errorCode: string | null, isZh: boolean): string {
  switch (errorCode) {
    case 'e2ee_account_unavailable':
    case 'e2ee_account_mismatch':
      return isZh
        ? '请先登录对应账号后再重置并重新配对工作区。'
        : 'Sign in to the workspace account before resetting and re-pairing.'
    case 'e2ee_local_agent_pending':
      return isZh
        ? '本机 Agent 正在处理中，请稍候片刻后重试确认状态。'
        : 'Local agent preparation is still in progress. Try again in a moment.'
    case 'e2ee_machine_permissions':
      return isZh
        ? '请检查本地加密目录权限（仅限当前系统用户访问）后重试。'
        : 'Check local encryption folder permissions for your user account, then retry.'
    case 'e2ee_machine_binding_conflict':
    case 'e2ee_binding_conflict':
      return isZh
        ? '本地绑定格式与新引擎仍冲突，请重新执行重置并配对。'
        : 'The local binding still conflicts with the upgraded engine. Retry reset and re-pair.'
    case 'e2ee_local_agent_unavailable':
    default:
      return isZh
        ? '本机 Agent 暂时不可用，请确认本地 Agent 已开启并运行后重试。'
        : 'Local agent is temporarily unavailable. Ensure it is running and try again.'
  }
}
