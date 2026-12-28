import { useEffect, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import { useTranslation } from 'react-i18next'
import type { ElectronCliState } from '@lody/shared/electron-ipc'
import { Button } from '@lody/ui/button'
import { AlertDialog } from '@lody/components/ui/dialog'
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
  REPAIR_WIZARD_ACTION_KEYS as ACTION,
  readRepairErrorCode,
  repairWizardDescriptionKeys,
  repairWizardErrorKey,
  repairWizardTitleKey,
  runIncompatibleE2eeAdmit,
  runIncompatibleE2eeResetAndPrepare
} from './local-e2ee-repair-wizard-core'

export function LocalE2eeRepairWizardHost() {
  const { t } = useTranslation()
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
  const title = t(repairWizardTitleKey(wizardState.step))
  const description = repairWizardDescriptionKeys(wizardState.step, wizardState.protection)
    .map((key) => t(key))
    .join(' ')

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
            {t(ACTION.workspaceLabel)}:{' '}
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
            {t(repairWizardErrorKey(wizardState.errorCode))}
          </p>
        )}

        <AlertDialog.Footer>
          {(wizardState.step === 'detected' ||
            wizardState.step === 'confirm_pair' ||
            wizardState.step === 'waiting_keys' ||
            wizardState.step === 'error') && (
            <Button variant="secondary" disabled={busy} onClick={handleDismiss}>
              {wizardState.step === 'confirm_pair' ? t(ACTION.cancel) : t(ACTION.later)}
            </Button>
          )}

          {wizardState.step === 'detected' && (
            <Button variant="primary" disabled={busy} onClick={() => void handleResetAndPrepare()}>
              {t(ACTION.resetAndRepair)}
            </Button>
          )}

          {wizardState.step === 'confirm_pair' && (
            <Button variant="primary" disabled={busy} onClick={() => void handleConfirmPair()}>
              {t(ACTION.confirmAndPair)}
            </Button>
          )}

          {wizardState.step === 'waiting_keys' && (
            <Button variant="primary" disabled={busy} onClick={() => void handleCheckStatus()}>
              {t(ACTION.checkStatus)}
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
              {t(ACTION.tryAgain)}
            </Button>
          )}

          {(wizardState.step === 'done' || wizardState.step === 'reset_only_done') && (
            <Button variant="primary" onClick={handleDismiss}>
              {t(ACTION.done)}
            </Button>
          )}
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog.Root>
  )
}
