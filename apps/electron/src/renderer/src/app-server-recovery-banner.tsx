import { useEffect, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import { useTranslation } from 'react-i18next'
import { Button } from '@lody/ui/button'
import { isWarmWindow } from '@lody/components/lib/desktop-window'
import { getIpcServices, onIpcEvent } from '@lody/components/lib/electron-ipc-client'
import { windowPreparationAtom } from '@lody/components/lib/window-preparation'
import {
  RECOVERY_BANNER_KEYS as KEYS,
  createInitialRecoveryBannerState,
  reconcileRecoveryBannerState,
  recoveryBannerDescriptionKey,
  recoveryBannerErrorKey,
  runAppServerRecoveryRestart,
  runAppServerRecoveryRetry,
  type AppServerRecoveryBannerState
} from './app-server-recovery-banner-core'

export function AppServerRecoveryBannerHost() {
  const { t } = useTranslation()
  const isPreparingWarm = useAtomValue(windowPreparationAtom)
  const [state, setState] = useState<AppServerRecoveryBannerState>(createInitialRecoveryBannerState)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const ipc = getIpcServices()
    if (!ipc) return undefined
    let active = true
    let receivedPush = false

    const unsubscribe = onIpcEvent('app.appServerRecovery', (nextRecovery) => {
      receivedPush = true
      if (!active) return
      setState((current) => reconcileRecoveryBannerState(current, nextRecovery))
    })

    void ipc.app
      .getAppServerBridgeStatus()
      .then((status) => {
        if (!active || receivedPush) return
        setState((current) => reconcileRecoveryBannerState(current, status.recovery ?? null))
      })
      .catch(() => undefined)

    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  const suppress = isWarmWindow() || isPreparingWarm
  if (suppress || !state.recovery) {
    return null
  }

  const recovery = state.recovery
  const busy = state.action !== 'idle'

  const handleRetry = async () => {
    const ipc = getIpcServices()
    if (!ipc || busy) return
    setState((current) => ({ ...current, action: 'retrying', error: null }))
    const outcome = await runAppServerRecoveryRetry(ipc)
    if (!mountedRef.current) return
    if (outcome.ok) {
      setState(createInitialRecoveryBannerState())
      return
    }
    setState((current) => ({
      ...current,
      action: 'idle',
      error: outcome.error
    }))
  }

  const handleRestart = async () => {
    const ipc = getIpcServices()
    if (!ipc || busy) return
    setState((current) => ({ ...current, action: 'restarting', error: null }))
    const outcome = await runAppServerRecoveryRestart(ipc)
    if (!mountedRef.current) return
    if (outcome.ok) return
    setState((current) => ({
      ...current,
      action: 'idle',
      error: outcome.error
    }))
  }

  return (
    <div className="pointer-events-none fixed inset-x-4 bottom-4 z-50 flex justify-center">
      <div
        role="alert"
        aria-live="assertive"
        data-testid="app-server-recovery-banner"
        data-recovery-fatal={recovery.fatal ? 'true' : 'false'}
        className="pointer-events-auto app-region-no-drag flex w-full max-w-xl items-start gap-3 rounded-lg border border-destructive/40 bg-card px-4 py-3 text-card-foreground shadow-lg"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="mt-0.5 size-4 shrink-0 text-destructive"
        >
          <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
        </svg>

        <div className="min-w-0 flex-1 space-y-1">
          <p className="m-0 text-sm font-medium text-foreground" style={{ textWrap: 'balance' }}>
            {t(KEYS.title)}
          </p>
          <p className="m-0 text-xs text-muted-foreground" style={{ textWrap: 'pretty' }}>
            {t(recoveryBannerDescriptionKey(recovery))}
          </p>
          {state.error ? (
            <p
              role="status"
              className="m-0 text-xs text-destructive"
              style={{ textWrap: 'pretty' }}
            >
              {t(recoveryBannerErrorKey(state.error))}
            </p>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2 self-center">
          {!recovery.fatal ? (
            <Button
              variant="secondary"
              size="small"
              disabled={busy}
              onClick={() => void handleRetry()}
            >
              {state.action === 'retrying' ? t(KEYS.retrying) : t(KEYS.retry)}
            </Button>
          ) : null}
          <Button
            variant="primary"
            size="small"
            disabled={busy}
            onClick={() => void handleRestart()}
          >
            {state.action === 'restarting' ? t(KEYS.restarting) : t(KEYS.restart)}
          </Button>
        </div>
      </div>
    </div>
  )
}
