import { useEffect, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import type { ElectronCliState } from '@lody/shared/electron-ipc'
import { Button } from '@lody/ui/button'
import { AlertDialog } from '@lody/components/ui/dialog'
import { languageAtom } from '@lody/components/atoms/settings'
import { currentWorkspaceIdAtom } from '@lody/components/atoms/workspace-context'
import { isTodayWindow, isWarmWindow } from '@lody/components/lib/desktop-window'
import { getIpcServices, onIpcEvent, sendIpc } from '@lody/components/lib/electron-ipc-client'
import { windowPreparationAtom } from '@lody/components/lib/window-preparation'
import {
  createInitialRepairWizardState,
  dismissRepairWizardState,
  reconcileRepairWizardWithCliState,
  type IncompatibleE2eeWorkspace,
  type LocalE2eeRepairWizardState
} from '../../shared/rust-e2ee-incompatibility'
import {
  formatRepairWizardError,
  readRepairErrorCode,
  runIncompatibleE2eeAdmit,
  runIncompatibleE2eeResetAndPrepare
} from './local-e2ee-repair-wizard-core'

function getWizardCopy(language: string) {
  const isZh = language.toLowerCase().startsWith('zh')
  if (isZh) {
    return {
      isZh,
      titleDetected: '加密引擎升级：需要重新配对本机 Agent',
      titleResetting: '正在归档旧配置并准备重新配对…',
      titleConfirm: '确认授权本机 Agent 访问工作区',
      titlePairing: '正在完成本机 Agent 配对…',
      titleWaiting: '已批准，正在等待密钥同步',
      titleResetOnly: '已重置旧的本地绑定配置',
      titleDone: '本机 Agent 已重新配对完成',
      titleError: '重置或重新配对未完成',
      descDetected:
        '检测到该工作区的本地加密绑定格式（binding.json）来自旧版引擎，已安全暂停本机 Agent 读写与同步。点击下方按钮将安全归档旧本地密钥（不影响云端历史与其它设备）并重新配对本机。',
      descResetting: '正在清理并归档旧格式本地绑定，随后准备新的本机配对凭证…',
      descConfirm:
        '旧本地绑定已归档。确认后将允许这台电脑上的 Lody 作为本机 Agent 重新访问此加密工作区。',
      fileProtectionNotice: '提示：这台机器的密钥将以本地文件形式保存。',
      descPairing: '正在向工作区账本写入本机授权并同步当前密钥…',
      descWaiting: '本机已获授权，正在等待工作区密钥分发生效。你也可以点击刷新核对最新状态。',
      descResetOnly:
        '旧格式的本地 Agent 数据已安全归档清理。请先在该工作区中完成当前桌面端设备配对，再启用本机 Agent。',
      descDone: '工作区已恢复正常解锁状态，本机 Agent 可以继续同步与执行任务。',
      workspaceLabel: '工作区 ID',
      later: '稍后处理',
      resetAndRepair: '重置并重新配对',
      confirmAndPair: '允许并重新配对',
      checkStatus: '刷新状态',
      tryAgain: '重试',
      doneButton: '完成',
      cancel: '取消'
    }
  }

  return {
    isZh,
    titleDetected: 'Encryption engine upgraded: re-pairing required',
    titleResetting: 'Archiving legacy data & preparing re-pair…',
    titleConfirm: 'Allow this computer to run agents again?',
    titlePairing: 'Completing local agent re-pairing…',
    titleWaiting: 'Approved — waiting for workspace keys',
    titleResetOnly: 'Legacy local binding reset',
    titleDone: 'Local agent re-paired',
    titleError: 'Could not complete reset & re-pair',
    descDetected:
      'This workspace has an older local encryption binding format (binding.json) that is incompatible with the upgraded Rust daemon. Local sync and execution are paused safely. Resetting archives the old local keys without touching cloud history or other devices, then walks you through re-pairing.',
    descResetting: 'Archiving the incompatible local binding and preparing fresh local agent keys…',
    descConfirm:
      'Legacy local binding has been archived. Allow Lody on this computer to re-pair and access this encrypted workspace.',
    fileProtectionNotice: 'This machine’s keys are saved as files.',
    descPairing: 'Recording machine approval and activating workspace keys…',
    descWaiting:
      'This machine is approved and waiting for key delivery to finish. You can check status again now.',
    descResetOnly:
      'Incompatible local agent data has been archived and cleared. Complete desktop device pairing for this workspace to finish enabling the local agent.',
    descDone: 'The workspace is unlocked and ready for local agent sync and execution.',
    workspaceLabel: 'Workspace ID',
    later: 'Later',
    resetAndRepair: 'Reset & Re-pair',
    confirmAndPair: 'Allow & Re-pair',
    checkStatus: 'Check Status',
    tryAgain: 'Try Again',
    doneButton: 'Done',
    cancel: 'Cancel'
  }
}

export function LocalE2eeRepairWizardHost() {
  const language = useAtomValue(languageAtom)
  const activeWorkspaceId = useAtomValue(currentWorkspaceIdAtom)
  const isPreparingWarm = useAtomValue(windowPreparationAtom)
  const [cliState, setCliState] = useState<ElectronCliState | null>(null)
  const [wizardState, setWizardState] = useState<LocalE2eeRepairWizardState>(
    createInitialRepairWizardState
  )

  const suppressWizard = isTodayWindow() || isWarmWindow() || isPreparingWarm
  const openedWorkspaceRef = useRef<string | null>(null)
  const resetIdByWorkspaceRef = useRef(new Map<string, string>())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      const openedWs = openedWorkspaceRef.current
      openedWorkspaceRef.current = null
      if (openedWs) {
        void getIpcServices()
          ?.e2ee.close(openedWs)
          .catch(() => {})
      }
    }
  }, [])

  useEffect(() => {
    const ipc = getIpcServices()
    if (!ipc) return
    let cancelled = false
    sendIpc('cli.subscribe', null)
    void ipc.cli
      .getState()
      .then((nextState) => {
        if (!cancelled) setCliState(nextState)
      })
      .catch(() => {})
    const unsubscribe = onIpcEvent('cli.state', (nextState) => {
      if (!cancelled) setCliState(nextState)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    setWizardState((current) =>
      reconcileRepairWizardWithCliState(current, {
        cliState,
        activeWorkspaceId,
        suppressWizard
      })
    )
  }, [cliState, activeWorkspaceId, suppressWizard])

  const closeOpenedWorkspaceIfAny = (workspaceId?: string) => {
    const opened = openedWorkspaceRef.current
    if (!opened) return
    if (workspaceId && opened !== workspaceId) return
    openedWorkspaceRef.current = null
    void getIpcServices()
      ?.e2ee.close(opened)
      .catch(() => {})
  }

  const targetWorkspace: IncompatibleE2eeWorkspace | null = wizardState.workspace
  const isOpen = wizardState.step !== 'closed' && targetWorkspace !== null
  const copy = getWizardCopy(
    language || (typeof navigator !== 'undefined' ? navigator.language : 'en')
  )

  const handleDismiss = () => {
    const busy = wizardState.step === 'resetting' || wizardState.step === 'pairing'
    if (busy) return
    closeOpenedWorkspaceIfAny(targetWorkspace?.workspaceId)
    setWizardState((current) => dismissRepairWizardState(current))
  }

  const handleResetAndPrepare = async () => {
    const ipc = getIpcServices()
    if (!ipc || !targetWorkspace) return
    const workspaceId = targetWorkspace.workspaceId
    const resetId = resetIdByWorkspaceRef.current.get(workspaceId) ?? crypto.randomUUID()
    resetIdByWorkspaceRef.current.set(workspaceId, resetId)

    setWizardState((current) => ({
      ...current,
      step: 'resetting',
      errorCode: null
    }))

    try {
      const outcome = await runIncompatibleE2eeResetAndPrepare({
        workspaceId,
        resetId,
        ipc
      })
      if (outcome.openedForRepair) {
        openedWorkspaceRef.current = workspaceId
      }
      resetIdByWorkspaceRef.current.delete(workspaceId)
      if (!mountedRef.current) return

      if (outcome.outcome === 'reset_only_done') {
        closeOpenedWorkspaceIfAny(workspaceId)
        setWizardState((current) => ({
          ...current,
          step: 'reset_only_done',
          pairingSessionId: null,
          protection: null,
          errorCode: null
        }))
        return
      }

      setWizardState((current) => ({
        ...current,
        step: 'confirm_pair',
        pairingSessionId: outcome.pairingSessionId,
        protection: outcome.protection,
        errorCode: null
      }))
    } catch (error) {
      if (!mountedRef.current) return
      setWizardState((current) => ({
        ...current,
        step: 'error',
        errorCode: readRepairErrorCode(error)
      }))
    }
  }

  const handleConfirmPair = async () => {
    const ipc = getIpcServices()
    if (!ipc || !targetWorkspace || !wizardState.pairingSessionId) return
    const workspaceId = targetWorkspace.workspaceId
    const pairingSessionId = wizardState.pairingSessionId

    setWizardState((current) => ({
      ...current,
      step: 'pairing',
      errorCode: null
    }))

    try {
      const outcome = await runIncompatibleE2eeAdmit({
        workspaceId,
        pairingSessionId,
        ipc
      })
      if (!mountedRef.current) return
      if (outcome.outcome === 'done') {
        closeOpenedWorkspaceIfAny(workspaceId)
        setWizardState((current) => ({
          ...current,
          step: 'done',
          errorCode: null
        }))
      } else {
        setWizardState((current) => ({
          ...current,
          step: 'waiting_keys',
          errorCode: null
        }))
      }
    } catch (error) {
      if (!mountedRef.current) return
      setWizardState((current) => ({
        ...current,
        step: 'error',
        errorCode: readRepairErrorCode(error)
      }))
    }
  }

  const handleCheckStatus = async () => {
    const ipc = getIpcServices()
    if (!ipc) return
    try {
      const next = await ipc.cli.getState()
      if (mountedRef.current) {
        setCliState(next)
      }
    } catch (error) {
      if (mountedRef.current) {
        setWizardState((current) => ({
          ...current,
          step: 'error',
          errorCode: readRepairErrorCode(error)
        }))
      }
    }
  }

  if (!isOpen || !targetWorkspace) {
    return null
  }

  const busy = wizardState.step === 'resetting' || wizardState.step === 'pairing'
  const title =
    wizardState.step === 'resetting'
      ? copy.titleResetting
      : wizardState.step === 'confirm_pair'
        ? copy.titleConfirm
        : wizardState.step === 'pairing'
          ? copy.titlePairing
          : wizardState.step === 'waiting_keys'
            ? copy.titleWaiting
            : wizardState.step === 'reset_only_done'
              ? copy.titleResetOnly
              : wizardState.step === 'done'
                ? copy.titleDone
                : wizardState.step === 'error'
                  ? copy.titleError
                  : copy.titleDetected

  const description =
    wizardState.step === 'resetting'
      ? copy.descResetting
      : wizardState.step === 'confirm_pair'
        ? `${copy.descConfirm}${wizardState.protection === 'file' ? ` ${copy.fileProtectionNotice}` : ''}`
        : wizardState.step === 'pairing'
          ? copy.descPairing
          : wizardState.step === 'waiting_keys'
            ? copy.descWaiting
            : wizardState.step === 'reset_only_done'
              ? copy.descResetOnly
              : wizardState.step === 'done'
                ? copy.descDone
                : copy.descDetected

  return (
    <AlertDialog.Root
      open={isOpen}
      onOpenChange={(open) => {
        if (!open && !busy) {
          handleDismiss()
        }
      }}
    >
      <AlertDialog.Content
        data-testid="local-e2ee-repair-wizard"
        data-wizard-step={wizardState.step}
      >
        <AlertDialog.Header>
          <AlertDialog.Title>{title}</AlertDialog.Title>
          <AlertDialog.Description>{description}</AlertDialog.Description>
        </AlertDialog.Header>

        <div className="flex flex-col gap-1 rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
          <div>
            {copy.workspaceLabel}:{' '}
            <span className="font-mono text-foreground break-all">
              {targetWorkspace.workspaceId}
            </span>
          </div>
          {targetWorkspace.detail && (
            <p className="m-0 text-[11px] text-muted-foreground break-all">
              {targetWorkspace.detail}
            </p>
          )}
        </div>

        {wizardState.step === 'error' && (
          <p
            role="alert"
            className="m-0 rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {formatRepairWizardError(wizardState.errorCode, copy.isZh)}
          </p>
        )}

        <AlertDialog.Footer>
          {(wizardState.step === 'detected' ||
            wizardState.step === 'confirm_pair' ||
            wizardState.step === 'waiting_keys' ||
            wizardState.step === 'error') && (
            <Button variant="secondary" disabled={busy} onClick={handleDismiss}>
              {wizardState.step === 'confirm_pair' ? copy.cancel : copy.later}
            </Button>
          )}

          {wizardState.step === 'detected' && (
            <Button variant="primary" disabled={busy} onClick={() => void handleResetAndPrepare()}>
              {copy.resetAndRepair}
            </Button>
          )}

          {wizardState.step === 'confirm_pair' && (
            <Button variant="primary" disabled={busy} onClick={() => void handleConfirmPair()}>
              {copy.confirmAndPair}
            </Button>
          )}

          {wizardState.step === 'waiting_keys' && (
            <Button variant="primary" disabled={busy} onClick={() => void handleCheckStatus()}>
              {copy.checkStatus}
            </Button>
          )}

          {wizardState.step === 'error' && (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                void (wizardState.pairingSessionId ? handleConfirmPair() : handleResetAndPrepare())
              }
            >
              {copy.tryAgain}
            </Button>
          )}

          {(wizardState.step === 'done' || wizardState.step === 'reset_only_done') && (
            <Button variant="primary" onClick={handleDismiss}>
              {copy.doneButton}
            </Button>
          )}
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog.Root>
  )
}
