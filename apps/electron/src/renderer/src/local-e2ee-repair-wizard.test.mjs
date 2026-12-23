import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  createInitialRepairWizardState,
  dismissRepairWizardState,
  extractIncompatibleE2eeWorkspaces,
  reconcileRepairWizardWithCliState,
  selectPrimaryIncompatibleWorkspace
} from '../../shared/rust-e2ee-incompatibility.ts'
import {
  REPAIR_WIZARD_ACTION_KEYS,
  readRepairErrorCode,
  repairWizardDescriptionKeys,
  repairWizardErrorKey,
  repairWizardTitleKey,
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
        throw new Error("Error invoking remote method 'e2ee.status': Error: e2ee_not_open")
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

  assert.equal(
    repairWizardErrorKey('e2ee_machine_binding_conflict'),
    'desktop.e2eeRepair.error.bindingConflict'
  )
  assert.equal(
    repairWizardErrorKey('e2ee_account_unavailable'),
    'desktop.e2eeRepair.error.accountUnavailable'
  )

  assert.equal(
    readRepairErrorCode(
      new Error("Error invoking remote method 'e2ee.open': Error: e2ee_custody_locked")
    ),
    'e2ee_custody_locked'
  )
  assert.equal(
    readRepairErrorCode("Error invoking remote method 'e2ee.status': Error: e2ee_storage"),
    'e2ee_storage'
  )
  assert.equal(
    readRepairErrorCode(
      new Error("Error invoking remote method 'e2ee.open': Error: e2ee_permissions")
    ),
    'e2ee_permissions'
  )
  assert.equal(
    readRepairErrorCode(
      new Error("Error invoking remote method 'e2ee.open': Error: e2ee_upgrade-required")
    ),
    'e2ee_upgrade-required'
  )

  const hostOpenCalls = []
  const hostOpenOutcome = await runIncompatibleE2eeResetAndPrepare({
    workspaceId: 'ws-host-masked',
    resetId: 'reset-uuid-3',
    ipc: {
      cli: {
        getState: async () => makeCliState(),
        resetIncompatibleLocalE2ee: async () => {
          hostOpenCalls.push('cli.reset')
          return { ok: true, workspaceId: 'ws-host-masked', removed: true }
        }
      },
      e2ee: {
        status: async () => {
          hostOpenCalls.push('e2ee.status')
          throw new Error(
            "Error invoking remote method 'e2ee.status': Error: e2ee_host_operation_failed"
          )
        },
        open: async () => {
          hostOpenCalls.push('e2ee.open')
          return { state: 'ready', hasDeviceCredential: true }
        },
        close: async () => {},
        resetLocalAgent: async () => {
          hostOpenCalls.push('e2ee.resetLocalAgent')
          return { ok: true }
        },
        prepareLocalAgent: async () => {
          hostOpenCalls.push('e2ee.prepareLocalAgent')
          return { pairingSessionId: 'pair-host', protection: 'os-keystore' }
        },
        admitLocalAgent: async () => ({ ready: true })
      }
    }
  })
  assert.equal(hostOpenOutcome.outcome, 'confirm_pair')
  assert.deepEqual(hostOpenCalls, [
    'e2ee.status',
    'e2ee.open',
    'e2ee.resetLocalAgent',
    'e2ee.prepareLocalAgent'
  ])

  let hostCliResetCalled = false
  await assert.rejects(
    runIncompatibleE2eeResetAndPrepare({
      workspaceId: 'ws-host-fail',
      resetId: 'reset-uuid-4',
      ipc: {
        cli: {
          getState: async () => makeCliState(),
          resetIncompatibleLocalE2ee: async () => {
            hostCliResetCalled = true
            return { ok: true, workspaceId: 'ws-host-fail', removed: true }
          }
        },
        e2ee: {
          status: async () => {
            throw new Error(
              "Error invoking remote method 'e2ee.status': Error: e2ee_host_operation_failed"
            )
          },
          open: async () => {
            throw new Error(
              "Error invoking remote method 'e2ee.open': Error: e2ee_host_operation_failed"
            )
          },
          close: async () => {},
          resetLocalAgent: async () => ({ ok: true }),
          prepareLocalAgent: async () => ({ pairingSessionId: 'pair-x', protection: 'file' }),
          admitLocalAgent: async () => ({ ready: false })
        }
      }
    }),
    /e2ee_host_operation_failed/
  )
  assert.equal(hostCliResetCalled, false)

  let conflictCliResetCalled = false
  await assert.rejects(
    runIncompatibleE2eeResetAndPrepare({
      workspaceId: 'ws-conflict',
      resetId: 'reset-uuid-5',
      ipc: {
        cli: {
          getState: async () => makeCliState(),
          resetIncompatibleLocalE2ee: async () => {
            conflictCliResetCalled = true
            return { ok: true, workspaceId: 'ws-conflict', removed: true }
          }
        },
        e2ee: {
          status: async () => {
            throw new Error(
              "Error invoking remote method 'e2ee.status': Error: e2ee_host_operation_failed"
            )
          },
          open: async () => {
            throw new Error("Error invoking remote method 'e2ee.open': Error: e2ee_conflict")
          },
          close: async () => {},
          resetLocalAgent: async () => ({ ok: true }),
          prepareLocalAgent: async () => ({ pairingSessionId: 'pair-x', protection: 'file' }),
          admitLocalAgent: async () => ({ ready: false })
        }
      }
    }),
    /e2ee_conflict/
  )
  assert.equal(conflictCliResetCalled, false)

  const english = readLocale('en')
  const generic = repairWizardErrorKey('e2ee_local_agent_unavailable')
  assert.equal(repairWizardErrorKey('something_new'), generic)
  for (const code of [
    'e2ee_custody_locked',
    'e2ee_storage',
    'e2ee_permissions',
    'e2ee_upgrade-required'
  ]) {
    assert.notEqual(repairWizardErrorKey(code), generic)
  }
  assert.match(english[repairWizardErrorKey('e2ee_custody_locked')], /keychain/i)
  assert.match(english[repairWizardErrorKey('e2ee_storage')], /storage|disk/i)
  assert.match(english[repairWizardErrorKey('e2ee_permissions')], /permissions/i)
  assert.match(english[repairWizardErrorKey('e2ee_upgrade-required')], /Update/i)
  assert.match(english[repairWizardErrorKey('e2ee_conflict')], /security codes/i)
  assert.match(readLocale('zh_CN')[repairWizardErrorKey('e2ee_conflict')], /安全码/)
})

void test('runIncompatibleE2eeResetAndPrepare releases repair-opened reader on later failure without closing pre-existing readers', async () => {
  const closedAfterPrepare = []
  await assert.rejects(
    runIncompatibleE2eeResetAndPrepare({
      workspaceId: 'ws-leak-prepare',
      resetId: 'reset-leak-1',
      ipc: {
        cli: {
          getState: async () => makeCliState(),
          resetIncompatibleLocalE2ee: async () => ({
            ok: true,
            workspaceId: 'ws-leak-prepare',
            removed: true
          })
        },
        e2ee: {
          status: async () => {
            throw new Error(
              "Error invoking remote method 'e2ee.status': Error: e2ee_host_operation_failed"
            )
          },
          open: async () => ({ state: 'ready', hasDeviceCredential: true }),
          close: async (workspaceId) => {
            closedAfterPrepare.push(workspaceId)
            throw new Error('close failed')
          },
          resetLocalAgent: async () => ({ ok: true }),
          prepareLocalAgent: async () => {
            throw new Error(
              "Error invoking remote method 'e2ee.prepareLocalAgent': Error: e2ee_storage"
            )
          },
          admitLocalAgent: async () => ({ ready: false })
        }
      }
    }),
    /e2ee_storage/
  )
  assert.deepEqual(closedAfterPrepare, ['ws-leak-prepare'])

  const closedAfterReset = []
  await assert.rejects(
    runIncompatibleE2eeResetAndPrepare({
      workspaceId: 'ws-leak-reset',
      resetId: 'reset-leak-2',
      ipc: {
        cli: {
          getState: async () => makeCliState(),
          resetIncompatibleLocalE2ee: async () => ({
            ok: true,
            workspaceId: 'ws-leak-reset',
            removed: true
          })
        },
        e2ee: {
          status: async () => {
            throw new Error(
              "Error invoking remote method 'e2ee.status': Error: e2ee_host_operation_failed"
            )
          },
          open: async () => ({ state: 'ready', hasDeviceCredential: true }),
          close: async (workspaceId) => {
            closedAfterReset.push(workspaceId)
          },
          resetLocalAgent: async () => {
            throw new Error(
              "Error invoking remote method 'e2ee.resetLocalAgent': Error: e2ee_conflict"
            )
          },
          prepareLocalAgent: async () => ({ pairingSessionId: 'pair-unused', protection: 'file' }),
          admitLocalAgent: async () => ({ ready: false })
        }
      }
    }),
    /e2ee_conflict/
  )
  assert.deepEqual(closedAfterReset, ['ws-leak-reset'])

  const closedAfterCliReset = []
  await assert.rejects(
    runIncompatibleE2eeResetAndPrepare({
      workspaceId: 'ws-leak-cli',
      resetId: 'reset-leak-3',
      ipc: {
        cli: {
          getState: async () => makeCliState(),
          resetIncompatibleLocalE2ee: async () => {
            throw new Error('e2ee_local_agent_unavailable')
          }
        },
        e2ee: {
          status: async () => {
            throw new Error("Error invoking remote method 'e2ee.status': Error: e2ee_not_open")
          },
          open: async () => ({ state: 'ready', hasDeviceCredential: false }),
          close: async (workspaceId) => {
            closedAfterCliReset.push(workspaceId)
          },
          resetLocalAgent: async () => ({ ok: true }),
          prepareLocalAgent: async () => ({ pairingSessionId: 'pair-unused', protection: 'file' }),
          admitLocalAgent: async () => ({ ready: false })
        }
      }
    }),
    /e2ee_local_agent_unavailable/
  )
  assert.deepEqual(closedAfterCliReset, ['ws-leak-cli'])

  const closedPreexisting = []
  await assert.rejects(
    runIncompatibleE2eeResetAndPrepare({
      workspaceId: 'ws-existing-reader',
      resetId: 'reset-leak-4',
      ipc: {
        cli: {
          getState: async () => makeCliState(),
          resetIncompatibleLocalE2ee: async () => ({
            ok: true,
            workspaceId: 'ws-existing-reader',
            removed: true
          })
        },
        e2ee: {
          status: async () => ({ state: 'ready', hasDeviceCredential: true }),
          open: async () => {
            throw new Error('should not open pre-existing reader')
          },
          close: async (workspaceId) => {
            closedPreexisting.push(workspaceId)
          },
          resetLocalAgent: async () => ({ ok: true }),
          prepareLocalAgent: async () => {
            throw new Error('e2ee_custody_locked')
          },
          admitLocalAgent: async () => ({ ready: false })
        }
      }
    }),
    /e2ee_custody_locked/
  )
  assert.deepEqual(closedPreexisting, [])
})

const LOCALES = ['en', 'zh_CN', 'zh_Hant', 'ja', 'ko', 'es', 'fr', 'ru']

function readLocale(language) {
  return JSON.parse(
    readFileSync(new URL(`../../../../../locales/${language}.json`, import.meta.url), 'utf8')
  )
}

void test('repair wizard copy follows the step and is translated in every product language', () => {
  assert.equal(repairWizardTitleKey('detected'), 'desktop.e2eeRepair.title.detected')
  assert.equal(repairWizardTitleKey('waiting_keys'), 'desktop.e2eeRepair.title.waiting')
  assert.deepEqual(repairWizardDescriptionKeys('confirm_pair', 'os-keystore'), [
    'desktop.e2eeRepair.description.confirm'
  ])
  // A machine without an OS keystore is told its keys are files.
  assert.deepEqual(repairWizardDescriptionKeys('confirm_pair', 'file'), [
    'desktop.e2eeRepair.description.confirm',
    'desktop.e2eeRepair.description.fileProtection'
  ])
  // The error step keeps the detected explanation; the error line says what failed.
  assert.deepEqual(repairWizardDescriptionKeys('error', null), [
    'desktop.e2eeRepair.description.detected'
  ])

  const steps = ['detected', 'resetting', 'confirm_pair', 'pairing', 'waiting_keys']
  const keys = new Set([
    ...[...steps, 'reset_only_done', 'done', 'error'].map(repairWizardTitleKey),
    ...[...steps, 'reset_only_done', 'done'].flatMap((step) =>
      repairWizardDescriptionKeys(step, 'file')
    ),
    ...[
      'e2ee_account_unavailable',
      'e2ee_local_agent_pending',
      'e2ee_custody_locked',
      'e2ee_storage',
      'e2ee_permissions',
      'e2ee_upgrade-required',
      'e2ee_conflict',
      'e2ee_binding_conflict',
      'e2ee_local_agent_unavailable'
    ].map(repairWizardErrorKey),
    ...Object.values(REPAIR_WIZARD_ACTION_KEYS)
  ])
  const english = readLocale('en')
  for (const language of LOCALES) {
    const resources = readLocale(language)
    for (const key of keys) {
      assert.equal(typeof resources[key], 'string', `${language} lacks ${key}`)
      assert.notEqual(resources[key].trim(), '', `${language} ${key} is empty`)
      if (language !== 'en') {
        // Every translated language states its own words rather than English ones.
        assert.notEqual(resources[key], english[key], `${language} ${key} is untranslated`)
      }
    }
  }
  // Traditional Chinese is its own text, not the Simplified table.
  const title = repairWizardTitleKey('detected')
  assert.notEqual(readLocale('zh_Hant')[title], readLocale('zh_CN')[title])
})
