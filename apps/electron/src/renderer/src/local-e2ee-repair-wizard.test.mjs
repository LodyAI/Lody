import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createInitialRepairWizardState,
  dismissRepairWizardState,
  extractIncompatibleE2eeWorkspaces,
  reconcileRepairWizardWithCliState,
  selectPrimaryIncompatibleWorkspace
} from '../../shared/rust-e2ee-incompatibility.ts'
import {
  formatRepairWizardError,
  runIncompatibleE2eeAdmit,
  runIncompatibleE2eeResetAndPrepare
} from './local-e2ee-repair-wizard-core.ts'

function makeCliState(overrides = {}) {
  return {
    phase: 'running',
    desiredState: 'running',
    localAgentEnabled: true,
    updatedAtMs: 1,
    preventSleepEnabled: false,
    runtime: {
      pid: 4242,
      port: 9000,
      version: '0.1.0',
      updatedAtMs: 1,
      e2ee: {
        workspaces: []
      }
    },
    ...overrides
  }
}

void test('extractIncompatibleE2eeWorkspaces merges daemon /state workspaces with live pairing conflicts', () => {
  const cliState = makeCliState({
    runtime: {
      pid: 4242,
      port: 9000,
      version: '0.1.0',
      updatedAtMs: 1,
      e2ee: {
        workspaces: [
          { workspaceId: 'ws-ok', state: 'unlocked', isFailClosed: false },
          {
            workspaceId: 'ws-bad',
            accountHashPrefix: 'acct1234',
            state: 'local_data_incompatible',
            detail: 'legacy binding.json version 1',
            isFailClosed: true
          }
        ]
      },
      e2eeBindingConflicts: [
        { workspaceId: 'ws-bad', detail: 'e2ee_binding_conflict', source: 'pairing_conflict' },
        { workspaceId: 'ws-pair', detail: 'e2ee_binding_conflict', source: 'pairing_conflict' }
      ]
    }
  })

  assert.deepEqual(extractIncompatibleE2eeWorkspaces(cliState), [
    {
      workspaceId: 'ws-bad',
      accountHashPrefix: 'acct1234',
      detail: 'legacy binding.json version 1',
      source: 'daemon_state'
    },
    {
      workspaceId: 'ws-pair',
      detail: 'e2ee_binding_conflict',
      source: 'pairing_conflict'
    }
  ])

  const picked = selectPrimaryIncompatibleWorkspace(
    extractIncompatibleE2eeWorkspaces(cliState),
    'ws-pair'
  )
  assert.equal(picked?.workspaceId, 'ws-pair')
})

void test('reconcileRepairWizardWithCliState triggers wizard cleanly, suppresses warm/today windows, and clears on recovery', () => {
  const incompatibleState = makeCliState({
    runtime: {
      pid: 4242,
      port: 9000,
      version: '0.1.0',
      updatedAtMs: 1,
      e2ee: {
        workspaces: [
          {
            workspaceId: 'ws-legacy',
            state: 'local_data_incompatible',
            detail: 'incompatible binding.json'
          }
        ]
      }
    }
  })

  const initial = createInitialRepairWizardState()
  const suppressed = reconcileRepairWizardWithCliState(initial, {
    cliState: incompatibleState,
    activeWorkspaceId: 'ws-legacy',
    suppressWizard: true
  })
  assert.equal(suppressed.step, 'closed')

  const detected = reconcileRepairWizardWithCliState(initial, {
    cliState: incompatibleState,
    activeWorkspaceId: 'ws-legacy',
    suppressWizard: false
  })
  assert.equal(detected.step, 'detected')
  assert.equal(detected.workspace?.workspaceId, 'ws-legacy')

  const dismissed = dismissRepairWizardState(detected)
  assert.equal(dismissed.step, 'closed')
  assert.deepEqual([...dismissed.dismissedWorkspaceIds], ['ws-legacy'])

  const staysDismissed = reconcileRepairWizardWithCliState(dismissed, {
    cliState: incompatibleState,
    activeWorkspaceId: 'ws-legacy',
    suppressWizard: false
  })
  assert.equal(staysDismissed.step, 'closed')

  // Waiting-keys auto-advances to done once daemon reports unlocked.
  const waitingState = {
    step: 'waiting_keys',
    workspace: { workspaceId: 'ws-legacy', source: 'daemon_state' },
    pairingSessionId: 'pair-1',
    protection: 'os-keystore',
    errorCode: null,
    dismissedWorkspaceIds: new Set()
  }
  const unlockedCliState = makeCliState({
    runtime: {
      pid: 4242,
      port: 9000,
      version: '0.1.0',
      updatedAtMs: 2,
      e2ee: {
        workspaces: [{ workspaceId: 'ws-legacy', state: 'unlocked' }]
      }
    }
  })
  const completed = reconcileRepairWizardWithCliState(waitingState, {
    cliState: unlockedCliState,
    activeWorkspaceId: 'ws-legacy',
    suppressWizard: false
  })
  assert.equal(completed.step, 'done')

  // Disabling local agent clears any open prompt.
  const disabled = reconcileRepairWizardWithCliState(detected, {
    cliState: makeCliState({ localAgentEnabled: false }),
    activeWorkspaceId: 'ws-legacy',
    suppressWizard: false
  })
  assert.equal(disabled.step, 'closed')
})

void test('runIncompatibleE2eeResetAndPrepare + runIncompatibleE2eeAdmit run full desktop re-pairing or fallback reset', async () => {
  const calls = []
  const fullIpc = {
    cli: {
      getState: async () => {
        calls.push(['cli.getState'])
        return makeCliState()
      },
      resetIncompatibleLocalE2ee: async () => {
        calls.push(['cli.resetIncompatibleLocalE2ee'])
        return { ok: true, workspaceId: 'ws-1', removed: true }
      }
    },
    e2ee: {
      status: async () => {
        calls.push(['e2ee.status'])
        throw new Error('e2ee_not_open')
      },
      open: async () => {
        calls.push(['e2ee.open'])
        return { state: 'ready', hasDeviceCredential: true }
      },
      close: async () => {},
      resetLocalAgent: async ({ workspaceId, resetId, confirm }) => {
        calls.push(['e2ee.resetLocalAgent', workspaceId, resetId, confirm])
        return { ok: true }
      },
      prepareLocalAgent: async (workspaceId) => {
        calls.push(['e2ee.prepareLocalAgent', workspaceId])
        return { pairingSessionId: 'pair-new', protection: 'file' }
      },
      admitLocalAgent: async (workspaceId, pairingSessionId) => {
        calls.push(['e2ee.admitLocalAgent', workspaceId, pairingSessionId])
        return { ready: true }
      }
    }
  }

  const prepared = await runIncompatibleE2eeResetAndPrepare({
    workspaceId: 'ws-1',
    resetId: 'reset-uuid-1',
    ipc: fullIpc
  })
  assert.deepEqual(prepared, {
    outcome: 'confirm_pair',
    pairingSessionId: 'pair-new',
    protection: 'file',
    openedForRepair: true
  })

  const admitted = await runIncompatibleE2eeAdmit({
    workspaceId: 'ws-1',
    pairingSessionId: prepared.pairingSessionId,
    ipc: fullIpc
  })
  assert.deepEqual(admitted, { outcome: 'done' })
  assert.deepEqual(calls, [
    ['e2ee.status'],
    ['e2ee.open'],
    ['e2ee.resetLocalAgent', 'ws-1', 'reset-uuid-1', true],
    ['e2ee.prepareLocalAgent', 'ws-1'],
    ['e2ee.admitLocalAgent', 'ws-1', 'pair-new'],
    ['cli.getState']
  ])

  // Fallback path when desktop has no credential for this workspace yet.
  const cliOnlyCalls = []
  const fallbackOutcome = await runIncompatibleE2eeResetAndPrepare({
    workspaceId: 'ws-2',
    resetId: 'reset-uuid-2',
    ipc: {
      cli: {
        getState: async () => makeCliState(),
        resetIncompatibleLocalE2ee: async (input) => {
          cliOnlyCalls.push(input)
          return { ok: true, workspaceId: 'ws-2', removed: true }
        }
      },
      e2ee: {
        status: async () => ({ state: 'uninitialized', hasDeviceCredential: false }),
        open: async () => {
          throw new Error('should not open when status already succeeded without credential')
        },
        close: async () => {},
        resetLocalAgent: async () => {
          throw new Error('should not call resetLocalAgent without credential')
        },
        prepareLocalAgent: async () => {
          throw new Error('should not call prepareLocalAgent without credential')
        },
        admitLocalAgent: async () => ({ ready: false })
      }
    }
  })
  assert.deepEqual(fallbackOutcome, { outcome: 'reset_only_done', openedForRepair: false })
  assert.deepEqual(cliOnlyCalls, [{ workspaceId: 'ws-2', resetId: 'reset-uuid-2' }])

  assert.match(formatRepairWizardError('e2ee_machine_binding_conflict', false), /conflicts/)
  assert.match(formatRepairWizardError('e2ee_account_unavailable', true), /账号/)
})
