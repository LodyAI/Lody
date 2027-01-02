import { useEffect, useState } from 'react'
import { useAtomValue } from 'jotai'
import { METHOD_CLIENT_EXECUTE } from '@lody/shared/app-server-wire'
import { currentWorkspaceIdAtom } from '@lody/components/atoms/workspace-context'
import { isWarmWindow } from '@lody/components/lib/desktop-window'
import { windowPreparationAtom } from '@lody/components/lib/window-preparation'
import { StableUnsyncedRecoveryBanner } from '@lody/components/components/stable-unsynced-recovery-banner'
import {
  computeRecoveryFingerprint,
  mergeStableUnsyncedSources,
  readDismissedRecoveryFingerprint,
  readStablePendingInputsReadOnly,
  readStableRoostReplicaReadOnly,
  writeDismissedRecoveryFingerprint,
  type StableUnsyncedScanResult,
  type StableUnsyncedServerReport
} from '@lody/components/lib/stable-unsynced-recovery'
import { getRendererAppServerBridge, isLocalCanonicalWorkspaceId } from './app-server-doc-bridge'

interface ClientExecuteReply {
  readonly reply?: {
    readonly kind?: string
    readonly data?: StableUnsyncedServerReport
  }
}

export function StableUnsyncedRecoveryHost() {
  const workspaceId = useAtomValue(currentWorkspaceIdAtom)
  const isPreparingWarm = useAtomValue(windowPreparationAtom)
  const [result, setResult] = useState<StableUnsyncedScanResult | null>(null)
  const [dismissedFp, setDismissedFp] = useState<string | null>(null)

  useEffect(() => {
    if (
      isWarmWindow() ||
      isPreparingWarm ||
      !workspaceId ||
      isLocalCanonicalWorkspaceId(workspaceId)
    ) {
      setResult(null)
      setDismissedFp(null)
      return
    }
    const bridge = getRendererAppServerBridge()
    if (!bridge) {
      setResult(null)
      setDismissedFp(null)
      return
    }

    let active = true
    const runScan = async () => {
      let report: StableUnsyncedServerReport | undefined
      try {
        const res = (await bridge.client.request(METHOD_CLIENT_EXECUTE, {
          command: {
            domain: 'extended',
            namespace: 'desktopWorkspace',
            action: 'scanStableUnsynced',
            schema_version: 1,
            payload: { workspaceId }
          }
        })) as ClientExecuteReply
        report = res?.reply?.data
      } catch {
        // Older daemons, signed-out state, or unreachable server stay quiet.
        return
      }
      if (!active || !report || report.workspaceId !== workspaceId || !report.accountId) {
        return
      }
      if (
        report.sources.loro.status === 'skipped_encrypted' ||
        report.sources.roost.status === 'skipped_encrypted'
      ) {
        setResult(null)
        setDismissedFp(null)
        return
      }
      if (report.sources.loro.status === 'absent' && report.sources.roost.status === 'absent') {
        setResult(null)
        setDismissedFp(null)
        return
      }
      const [pendingInputs, roostReplica] = await Promise.all([
        readStablePendingInputsReadOnly({
          accountId: report.accountId,
          workspaceId,
          ownerMode: 'cloud_hybrid'
        }),
        readStableRoostReplicaReadOnly({
          accountId: report.accountId,
          workspaceId
        })
      ])
      if (!active) return
      const merged = mergeStableUnsyncedSources(report, pendingInputs, roostReplica)
      if (!merged.shouldShow) {
        const notableErrors = merged.sourceErrors.filter(
          (err) => err.code !== 'cancelled' && err.code !== 'in_use'
        )
        if (notableErrors.length > 0) {
          console.warn('[stable-unsynced-recovery] source read errors with no recoverable items', {
            workspaceId,
            errors: notableErrors.map((err) => ({ source: err.source, code: err.code }))
          })
        }
        setResult(null)
        setDismissedFp(null)
        return
      }
      setDismissedFp(readDismissedRecoveryFingerprint(merged.accountId, workspaceId))
      setResult(merged)
    }

    const stopReady = bridge.client.onReady(() => {
      void runScan()
    })
    void runScan()

    return () => {
      active = false
      stopReady()
    }
  }, [workspaceId, isPreparingWarm])

  if (!result || !result.shouldShow) {
    return null
  }
  const fingerprint = computeRecoveryFingerprint(result)
  if (dismissedFp === fingerprint) {
    return null
  }

  return (
    <StableUnsyncedRecoveryBanner
      result={result}
      onDismiss={() => {
        writeDismissedRecoveryFingerprint(result.accountId, result.workspaceId, fingerprint)
        setDismissedFp(fingerprint)
      }}
    />
  )
}
