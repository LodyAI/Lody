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
    case 'e2ee_custody_locked':
      return isZh
        ? '系统钥匙串已锁定，请解锁后重试。'
        : 'Your system keychain is locked. Unlock it and try again.'
    case 'e2ee_storage':
      return isZh
        ? '无法读写本地加密存储，请检查磁盘空间和存储访问权限后重试。'
        : 'Could not read or write local encrypted storage. Free up disk space or check storage access, then try again.'
    case 'e2ee_permissions':
    case 'e2ee_machine_permissions':
      return isZh
        ? '请检查本地加密目录权限（仅限当前系统用户访问）后重试。'
        : 'Check local encryption folder permissions for your user account, then retry.'
    case 'e2ee_upgrade-required':
      return isZh
        ? '需要更新 Lody 后才能修复此工作区。'
        : 'Update Lody before repairing this workspace.'
    case 'e2ee_conflict':
      return isZh
        ? '本地身份记录与服务端冲突，已停止重置。请先在可信的已配对设备上比较安全码。'
        : 'Local identity records conflict with the server, so reset was stopped. Compare security codes on a trusted paired device first.'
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
