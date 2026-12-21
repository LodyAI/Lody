import type { ElectronCliState } from '@lody/shared/electron-ipc'

export type IncompatibleE2eeWorkspace = {
  workspaceId: string
  detail?: string
  accountHashPrefix?: string
  source: 'daemon_state' | 'pairing_conflict'
}

export type LocalE2eeRepairWizardStep =
  | 'closed'
  | 'detected'
  | 'resetting'
  | 'confirm_pair'
  | 'pairing'
  | 'waiting_keys'
  | 'reset_only_done'
  | 'done'
  | 'error'

export type LocalE2eeRepairWizardState = {
  step: LocalE2eeRepairWizardStep
  workspace: IncompatibleE2eeWorkspace | null
  dismissedWorkspaceIds: ReadonlySet<string>
  pairingSessionId: string | null
  protection: 'os-keystore' | 'file' | null
  errorCode: string | null
}

const ACTIVE_CLI_PHASES = new Set(['running', 'degraded', 'reconnecting', 'offline'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Extracts workspaces reported in `local_data_incompatible` (or `e2ee_binding_conflict`)
 * from an `ElectronCliState` snapshot. Returns an empty list when the local agent is
 * disabled or not running so stale snapshots never trigger false repair prompts.
 */
export function extractIncompatibleE2eeWorkspaces(
  state: ElectronCliState | null | undefined
): IncompatibleE2eeWorkspace[] {
  if (!state || !state.localAgentEnabled) return []
  if (!ACTIVE_CLI_PHASES.has(state.phase)) return []

  const runtime = state.runtime as Record<string, unknown> | undefined
  if (!isRecord(runtime)) return []

  const byId = new Map<string, IncompatibleE2eeWorkspace>()

  const e2ee = runtime.e2ee
  if (isRecord(e2ee) && Array.isArray(e2ee.workspaces)) {
    for (const item of e2ee.workspaces) {
      if (!isRecord(item)) continue
      if (item.state !== 'local_data_incompatible') continue
      const workspaceId = readNonEmptyString(item.workspaceId)
      if (!workspaceId) continue
      byId.set(workspaceId, {
        workspaceId,
        ...(readNonEmptyString(item.detail) ? { detail: readNonEmptyString(item.detail) } : {}),
        ...(readNonEmptyString(item.accountHashPrefix)
          ? { accountHashPrefix: readNonEmptyString(item.accountHashPrefix) }
          : {}),
        source: 'daemon_state'
      })
    }
  }

  const bindingConflicts = runtime.e2eeBindingConflicts
  if (Array.isArray(bindingConflicts)) {
    for (const item of bindingConflicts) {
      if (!isRecord(item)) continue
      const workspaceId = readNonEmptyString(item.workspaceId)
      if (!workspaceId || byId.has(workspaceId)) continue
      byId.set(workspaceId, {
        workspaceId,
        ...(readNonEmptyString(item.detail) ? { detail: readNonEmptyString(item.detail) } : {}),
        ...(readNonEmptyString(item.accountHashPrefix)
          ? { accountHashPrefix: readNonEmptyString(item.accountHashPrefix) }
          : {}),
        source: 'pairing_conflict'
      })
    }
  }

  return Array.from(byId.values())
}

/**
 * Checks whether the daemon runtime reports a workspace as `unlocked`.
 */
export function isDaemonWorkspaceUnlocked(
  state: ElectronCliState | null | undefined,
  workspaceId: string
): boolean {
  if (!state || !state.localAgentEnabled || !ACTIVE_CLI_PHASES.has(state.phase)) {
    return false
  }
  const runtime = state.runtime as Record<string, unknown> | undefined
  if (!isRecord(runtime) || !isRecord(runtime.e2ee) || !Array.isArray(runtime.e2ee.workspaces)) {
    return false
  }
  return runtime.e2ee.workspaces.some(
    (item) => isRecord(item) && item.workspaceId === workspaceId && item.state === 'unlocked'
  )
}

export function selectPrimaryIncompatibleWorkspace(
  workspaces: readonly IncompatibleE2eeWorkspace[],
  activeWorkspaceId?: string | null
): IncompatibleE2eeWorkspace | null {
  if (workspaces.length === 0) return null
  if (activeWorkspaceId) {
    const matching = workspaces.find((ws) => ws.workspaceId === activeWorkspaceId)
    if (matching) return matching
  }
  return workspaces[0] ?? null
}

export function createInitialRepairWizardState(): LocalE2eeRepairWizardState {
  return {
    step: 'closed',
    workspace: null,
    dismissedWorkspaceIds: new Set<string>(),
    pairingSessionId: null,
    protection: null,
    errorCode: null
  }
}

/**
 * Pure state reconciliation for the `local_data_incompatible` repair wizard when
 * CLI runtime state updates or the active workspace changes.
 */
export function reconcileRepairWizardWithCliState(
  current: LocalE2eeRepairWizardState,
  input: {
    cliState: ElectronCliState | null | undefined
    activeWorkspaceId?: string | null
    suppressWizard?: boolean
  }
): LocalE2eeRepairWizardState {
  const incompatible = extractIncompatibleE2eeWorkspaces(input.cliState)
  const activeIds = new Set(incompatible.map((ws) => ws.workspaceId))

  const nextDismissed = new Set<string>()
  for (const id of current.dismissedWorkspaceIds) {
    if (activeIds.has(id)) nextDismissed.add(id)
  }

  if (input.suppressWizard) {
    return {
      ...current,
      step: 'closed',
      workspace: null,
      dismissedWorkspaceIds: nextDismissed,
      pairingSessionId: null,
      protection: null,
      errorCode: null
    }
  }

  if (current.step !== 'closed' && current.workspace) {
    const updatedTarget = incompatible.find(
      (ws) => ws.workspaceId === current.workspace!.workspaceId
    )
    if (
      current.step === 'waiting_keys' &&
      isDaemonWorkspaceUnlocked(input.cliState, current.workspace.workspaceId)
    ) {
      return {
        ...current,
        step: 'done',
        dismissedWorkspaceIds: nextDismissed,
        errorCode: null
      }
    }
    if (!updatedTarget && current.step === 'detected') {
      const fallback = selectPrimaryIncompatibleWorkspace(
        incompatible.filter((ws) => !nextDismissed.has(ws.workspaceId)),
        input.activeWorkspaceId
      )
      return {
        ...current,
        step: fallback ? 'detected' : 'closed',
        workspace: fallback,
        dismissedWorkspaceIds: nextDismissed,
        pairingSessionId: null,
        protection: null,
        errorCode: null
      }
    }
    if (updatedTarget) {
      return {
        ...current,
        workspace: updatedTarget,
        dismissedWorkspaceIds: nextDismissed
      }
    }
    return {
      ...current,
      dismissedWorkspaceIds: nextDismissed
    }
  }

  const candidate = selectPrimaryIncompatibleWorkspace(
    incompatible.filter((ws) => !nextDismissed.has(ws.workspaceId)),
    input.activeWorkspaceId
  )
  if (!candidate) {
    return {
      ...current,
      dismissedWorkspaceIds: nextDismissed
    }
  }

  return {
    step: 'detected',
    workspace: candidate,
    dismissedWorkspaceIds: nextDismissed,
    pairingSessionId: null,
    protection: null,
    errorCode: null
  }
}

export function dismissRepairWizardState(
  current: LocalE2eeRepairWizardState
): LocalE2eeRepairWizardState {
  const nextDismissed = new Set(current.dismissedWorkspaceIds)
  if (current.workspace && current.step !== 'done' && current.step !== 'reset_only_done') {
    nextDismissed.add(current.workspace.workspaceId)
  }
  return {
    step: 'closed',
    workspace: null,
    dismissedWorkspaceIds: nextDismissed,
    pairingSessionId: null,
    protection: null,
    errorCode: null
  }
}
