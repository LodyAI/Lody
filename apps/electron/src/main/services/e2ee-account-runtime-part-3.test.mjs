import {
  BackendError,
  Bytes,
  Context,
  DatabaseSync,
  E2eeDeviceRevokedError,
  E2eeMemberRemovedError,
  Effect,
  EventEmitter,
  Exit,
  Fiber,
  KEY_DELIVERY_RETRY_DELAYS,
  LedgerJoinSource,
  LedgerLogError,
  KeyMailbox,
  Layer,
  ObservedLedgerStorage,
  RELAY_CALL_S,
  Result,
  Scope,
  TOKEN_MINT_S,
  WorkspaceKeyRoundFailure,
  account,
  accountPairingFixture,
  appendLedgerHistory,
  approvalDevice,
  approvalRequest,
  assert,
  blockedApproverListing,
  claimCalls,
  createAccountWorkspace,
  criticalPath,
  decodeRecord,
  deferredMember,
  derivePairingKeys,
  disposePairingKeys,
  drainMainProcessQuitResources,
  e2eeIpcDependencies,
  encodePairingSecret,
  fakeKeyDeliveryTimers,
  formatPairingString,
  hashRecordBytes,
  hostLedgerHistory,
  isIpcInvokeChannel,
  join,
  keyDeliveryState,
  load,
  makeSqliteKeyMailbox,
  memberApprovalFixture,
  memberIpcFixture,
  nativeAccountFixture,
  newDesktopAccountPairing,
  personalApprovalFixture,
  personalApprovalRequest,
  plain,
  prepareLedgerCommand,
  randomUUID,
  readObservedLedgerTip,
  readdir,
  referenceKeyMailbox,
  relaySignedOffer,
  retainObservedLedgerTip,
  rotatedTeam,
  settle,
  signLedgerRecord,
  slowSignIn,
  slowSignInAccount,
  test,
  twoDeviceMemberJoin,
  verifyLedger
} from './e2ee-account-runtime-test-helpers.mjs'
import { memberSafetyNumber } from '@lody/e2ee-client/member'
import { deviceIdOf } from '@lody/e2ee-core/protocol'

void test('a personal delivery retry cannot cross a same-account logout and login generation', async () => {
  let outage = true
  const delivered = []
  const f = await personalApprovalFixture({
    distribution: () =>
      Effect.sync(() => {
        if (outage) throw new Error('e2ee_management_retry')
        delivered.push(f.identity.generation)
      })
  })
  const clock = fakeKeyDeliveryTimers()
  f.ipc.keyDeliveryTimers = clock.timers
  await f.ipc.approvePersonalJoin('team', f.session)
  await f.ipc.keyDeliveryIdle('A', 'team')
  assert.equal(keyDeliveryState(f, personalApprovalRequest).state, 'failed')
  f.identity.userId = undefined
  f.identity.generation++
  f.identity.userId = 'A'
  f.identity.generation++
  outage = false
  clock.pending.shift().run()
  await f.ipc.keyDeliveryIdle('A', 'team')
  assert.deepEqual(delivered, [])
  assert.equal(f.ipc.keyDelivery.slots.has('A\nteam'), false)
  assert.deepEqual(clock.pending, [])
})

void test('a personal delivery registered on approval retires after same-account re-login', async () => {
  const f = await personalApprovalFixture()
  const approval = f.ipc.approvePersonalJoin('team', f.session)
  let delivery
  try {
    await f.keyEntered.promise
    assert.deepEqual(plain(await approval), { admitted: true, invitationPublished: false })
    delivery = f.ipc.keyDeliveryIdle('A', 'team')
    f.identity.userId = undefined
    f.identity.generation++
    f.identity.userId = 'A'
    f.identity.generation++
    f.keyGate.resolve()
    await delivery
    assert.equal(f.ipc.keyDelivery.slots.has('A\nteam'), false)
  } finally {
    f.keyGate.resolve()
    await approval.catch(() => {})
    await delivery
  }
})

void test(
  'an admin sees a committed member admitted before key delivery ends; main finishes delivery after the window closes',
  { timeout: 5000 },
  async () => {
    // keyRound never settles until keyGate opens: the approval must not wait for it.
    const f = await memberApprovalFixture()
    const approved = await f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd')
    assert.deepEqual(plain(approved), {
      admitted: true,
      keyPending: true,
      keyDelivery: 'delivering'
    })
    await f.keyEntered.promise
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'delivering' }
    ])
    f.owner().readers.get('team').delete(1)
    assert.deepEqual(f.closed, [])
    f.keyGate.resolve()
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(f.closed, ['original-A'])
    f.owner().readers.set('team', new Map([[1, 1]]))
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'delivered' }
    ])
  }
)

void test(
  'an account-pairing key delivery that fails is retried by main on its own due timer until delivered, with no page, poll or explicit retry',
  { timeout: 5000 },
  async () => {
    const outcomes = [Effect.fail(new Error('e2ee_management_retry')), Effect.void]
    const f = await memberApprovalFixture(() => outcomes.shift() ?? Effect.die('unexpected round'))
    let now = 1_000
    f.ipc.keyDeliveryNow = () => now
    const clock = fakeKeyDeliveryTimers()
    f.ipc.keyDeliveryTimers = clock.timers
    const requestId = `account-device-${randomUUID()}`
    f.ipc.trackKeyDelivery('A', 'team', requestId, approvalDevice)
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.equal(keyDeliveryState(f, requestId).state, 'failed')
    assert.deepEqual(
      clock.pending.map((timer) => timer.ms),
      [KEY_DELIVERY_RETRY_DELAYS[0]]
    )
    now += KEY_DELIVERY_RETRY_DELAYS[0]
    clock.pending.shift().run()
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.equal(keyDeliveryState(f, requestId).state, 'delivered')
    assert.equal(outcomes.length, 0)
    assert.deepEqual(clock.pending, [])
  }
)

void test(
  'a new device waiting for its key gets the first desktop delivery retry 500 ms after a failed delivery',
  { timeout: 5000 },
  async () => {
    // A transient refusal right after approval must not hold the requester back for the
    // long tail of the backoff: the first retry follows the shared fast schedule.
    const f = await memberApprovalFixture(() => Effect.fail(new Error('e2ee_management_retry')))
    f.ipc.keyDeliveryNow = () => 1_000
    const clock = fakeKeyDeliveryTimers()
    f.ipc.keyDeliveryTimers = clock.timers
    const requestId = `account-device-${randomUUID()}`
    f.ipc.trackKeyDelivery('A', 'team', requestId, approvalDevice)
    await f.ipc.keyDeliveryIdle('A', 'team')
    const failed = keyDeliveryState(f, requestId)
    assert.equal(failed.state, 'failed')
    assert.equal(failed.retryAt, 1_500)
    assert.deepEqual(
      clock.pending.map((timer) => timer.ms),
      [500]
    )
  }
)

void test(
  'the main-owned key delivery timer is bounded and ends when the signed-in account changes',
  { timeout: 5000 },
  async () => {
    let rounds = 0
    const f = await memberApprovalFixture(() =>
      Effect.suspend(() => {
        rounds += 1
        return Effect.fail(new Error('e2ee_management_retry'))
      })
    )
    let now = 1_000
    f.ipc.keyDeliveryNow = () => now
    const clock = fakeKeyDeliveryTimers()
    f.ipc.keyDeliveryTimers = clock.timers
    const requestId = `account-device-${randomUUID()}`
    f.ipc.trackKeyDelivery('A', 'team', requestId, approvalDevice)
    await f.ipc.keyDeliveryIdle('A', 'team')
    for (let retry = 0; retry < 8; retry++) {
      assert.equal(clock.pending.length, 1)
      now += clock.pending[0].ms
      clock.pending.shift().run()
      await f.ipc.keyDeliveryIdle('A', 'team')
    }
    assert.equal(rounds, 9)
    // The bound stops the timer; the failure stays visible for a poll or explicit retry.
    assert.deepEqual(clock.pending, [])
    assert.equal(keyDeliveryState(f, requestId).state, 'failed')

    // A later admission starts a fresh bound; an account change before the timer fires
    // drops the slot without another round.
    const next = `account-device-${randomUUID()}`
    f.ipc.trackKeyDelivery('A', 'team', next, approvalDevice)
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.equal(clock.pending.length, 1)
    f.identity.userId = 'B'
    const before = rounds
    clock.pending.shift().run()
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.equal(rounds, before)
    assert.equal(f.ipc.keyDelivery.slots.has('A\nteam'), false)
  }
)

void test(
  'a request admitted while the second delivery pass runs is still delivered by main without a poll',
  { timeout: 5000 },
  async () => {
    // Each round waits for its own gate, so the test decides when each pass ends.
    const gates = []
    const entered = []
    const f = await memberApprovalFixture(() =>
      Effect.promise(() => {
        const gate = deferredMember()
        gates.push(gate)
        entered.shift()?.resolve()
        return gate.promise
      })
    )
    const clock = fakeKeyDeliveryTimers()
    f.ipc.keyDeliveryTimers = clock.timers
    const round = () => {
      const signal = deferredMember()
      entered.push(signal)
      return signal.promise
    }
    const first = `account-device-${randomUUID()}`
    const second = `account-device-${randomUUID()}`
    const third = `account-device-${randomUUID()}`
    let started = round()
    f.ipc.trackKeyDelivery('A', 'team', first, approvalDevice)
    await started
    f.ipc.trackKeyDelivery('A', 'team', second, approvalDevice)
    started = round()
    gates[0].resolve()
    await started
    f.ipc.trackKeyDelivery('A', 'team', third, approvalDevice)
    gates[1].resolve()
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.equal(keyDeliveryState(f, third).state, 'pending')
    // Main scheduled it at once; firing that timer is the only step taken here.
    assert.deepEqual(
      clock.pending.map((timer) => timer.ms),
      [0]
    )
    started = round()
    clock.pending.shift().run()
    await started
    gates[2].resolve()
    await f.ipc.keyDeliveryIdle('A', 'team')
    for (const requestId of [first, second, third])
      assert.equal(keyDeliveryState(f, requestId).state, 'delivered')
    assert.deepEqual(clock.pending, [])
  }
)

void test('inline publication marks delivery without a network round and its late receipt cannot survive reset', async () => {
  const f = await memberApprovalFixture(() =>
    Effect.die(new Error('inline delivery must not start a round'))
  )
  const first = f.ipc.keyDelivery.prepareInline('A', 'team', 'inline-first', approvalDevice)
  assert.equal(first.active(), true)
  first.delivered()
  assert.equal(f.ipc.keyDelivery.list('A', 'team')[0].state, 'delivered')
  const late = f.ipc.keyDelivery.prepareInline('A', 'team', 'inline-late', approvalDevice)
  await f.ipc
    .resetIdentity({ workspaceId: 'team', resetId: randomUUID(), confirm: true })
    .catch(() => {})
  assert.equal(late.active(), false)
  late.delivered()
  assert.equal(f.ipc.keyDelivery.slots.has('A\nteam'), false)
})

void test(
  'a workspace reset ends its pending key delivery so no timer reopens it',
  { timeout: 5000 },
  async () => {
    let rounds = 0
    const f = await memberApprovalFixture(() =>
      Effect.suspend(() => {
        rounds += 1
        return Effect.fail(new Error('e2ee_management_retry'))
      })
    )
    const clock = fakeKeyDeliveryTimers()
    f.ipc.keyDeliveryTimers = clock.timers
    f.ipc.trackKeyDelivery('A', 'team', `account-device-${randomUUID()}`, approvalDevice)
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.equal(clock.pending.length, 1)
    // The reset itself is outside this fixture; the delivery must end before it runs.
    await f.ipc
      .resetIdentity({ workspaceId: 'team', resetId: randomUUID(), confirm: true })
      .catch(() => {})
    assert.deepEqual(clock.pending, [])
    assert.equal(f.ipc.keyDelivery.slots.has('A\nteam'), false)
    assert.equal(rounds, 1)
  }
)

void test(
  'a key delivery round already in flight never reopens a workspace reset during it',
  { timeout: 5000 },
  async () => {
    let rounds = 0
    const f = await memberApprovalFixture(() =>
      Effect.sync(() => {
        rounds += 1
      })
    )
    const clock = fakeKeyDeliveryTimers()
    f.ipc.keyDeliveryTimers = clock.timers
    let opens = 0
    const owner = f.owner()
    const open = owner.host.open
    owner.host.open = (...args) => {
      opens += 1
      return open(...args)
    }
    // The round has started and waits for its cloud client when the reset arrives.
    f.holdCloud()
    f.ipc.trackKeyDelivery('A', 'team', `account-device-${randomUUID()}`, approvalDevice)
    await f.cloudEntered.promise
    const inFlight = f.ipc.keyDelivery.idle('A', 'team')
    await f.ipc
      .resetIdentity({ workspaceId: 'team', resetId: randomUUID(), confirm: true })
      .catch(() => {})
    f.cloudGate.resolve()
    await inFlight
    assert.equal(opens, 0)
    assert.equal(rounds, 0)
    assert.equal(f.ipc.keyDelivery.slots.has('A\nteam'), false)
    assert.deepEqual(clock.pending, [])
  }
)

void test(
  'a key delivery round already in flight never opens the workspace after the account changes',
  { timeout: 5000 },
  async () => {
    let rounds = 0
    const f = await memberApprovalFixture(() =>
      Effect.sync(() => {
        rounds += 1
      })
    )
    const clock = fakeKeyDeliveryTimers()
    f.ipc.keyDeliveryTimers = clock.timers
    let opens = 0
    const owner = f.owner()
    const open = owner.host.open
    owner.host.open = (...args) => {
      opens += 1
      return open(...args)
    }
    // The round has started and waits for its cloud client when account B signs in.
    f.holdCloud()
    f.ipc.trackKeyDelivery('A', 'team', `account-device-${randomUUID()}`, approvalDevice)
    await f.cloudEntered.promise
    const inFlight = f.ipc.keyDelivery.idle('A', 'team')
    f.identity.userId = 'B'
    f.identity.generation++
    f.cloudGate.resolve()
    await inFlight
    assert.equal(opens, 0)
    assert.equal(rounds, 0)
    // The slot is aborted and dropped, so no timer or poll resumes it for account B.
    assert.equal(f.ipc.keyDelivery.slots.has('A\nteam'), false)
    assert.deepEqual(clock.pending, [])
  }
)

void test(
  'a failed key delivery stays visible by code and the next due periodic poll retries it until delivered',
  { timeout: 5000 },
  async () => {
    const outcomes = [Effect.fail(new Error('e2ee_management_retry')), Effect.void]
    const f = await memberApprovalFixture(() => outcomes.shift() ?? Effect.die('unexpected round'))
    let now = 1_000
    f.ipc.keyDeliveryNow = () => now
    const approved = await f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd')
    assert.equal(approved.admitted, true)
    await f.ipc.keyDeliveryIdle('A', 'team')
    const failed = [{ requestId: approvalRequest, state: 'failed', code: 'e2ee_management_retry' }]
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), failed)
    // A poll inside the backoff interval does not start another round.
    await f.ipc.memberJoinRequests('team')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), failed)
    assert.equal(outcomes.length, 1)
    now += KEY_DELIVERY_RETRY_DELAYS[0]
    // The next member-requests poll drives the due retry.
    await f.ipc.memberJoinRequests('team')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'delivered' }
    ])
  }
)

void test(
  'a committed admission missing from the local verified ledger is never reported delivered; a later poll ingests it first',
  { timeout: 5000 },
  async () => {
    // Distribution selects targets from the local verified ledger: without the
    // admission a key round succeeds with zero recipients.
    const ledger = { relayHasAdmission: false, historyFails: true }
    let rounds = 0
    const f = await memberApprovalFixture(
      () =>
        Effect.sync(() => {
          rounds++
        }),
      ledger
    )
    let now = 1_000
    f.ipc.keyDeliveryNow = () => now
    const approved = await f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd')
    assert.equal(approved.admitted, true)
    await f.ipc.keyDeliveryIdle('A', 'team')
    const lagging = plain((await f.ipc.memberKeyDeliveries('team')).items)
    assert.equal(lagging.length, 1)
    assert.notEqual(lagging[0].state, 'delivered')
    // The relay now serves the admission; the next due poll ingests before distributing.
    ledger.historyFails = false
    ledger.relayHasAdmission = true
    now += KEY_DELIVERY_RETRY_DELAYS[0]
    await f.ipc.memberJoinRequests('team')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'delivered' }
    ])
    assert.ok(rounds >= 1)
  }
)

for (const [name, nested] of [
  ['member removal', () => new E2eeMemberRemovedError()],
  ['device revocation', () => new E2eeDeviceRevokedError()],
  ['a missing binding', () => Object.assign(new Error('synthetic'), { code: 'missing-binding' })],
  [
    'a restart-required owner',
    () => Object.assign(new Error('synthetic'), { code: 'restart-required' })
  ]
])
  void test(
    `${name} nested in a key-round failure ends delivery from this device without retries`,
    { timeout: 5000 },
    async () => {
      let rounds = 0
      const f = await memberApprovalFixture(() =>
        Effect.suspend(() => {
          rounds++
          return Effect.fail(
            new WorkspaceKeyRoundFailure({
              receive: Result.succeed({}),
              distribution: Result.fail(nested()),
              reportsAfterSend: Result.succeed({}),
              cursors: {}
            })
          )
        })
      )
      let now = 1_000
      f.ipc.keyDeliveryNow = () => now
      await f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd')
      await f.ipc.keyDeliveryIdle('A', 'team')
      assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [])
      now += 10 * 60_000
      await f.ipc.memberJoinRequests('team')
      await f.ipc.keyDeliveryIdle('A', 'team')
      assert.equal(rounds, 1)
    }
  )

void test(
  'a successful key round without a stored envelope for the member stays retryable',
  { timeout: 5000 },
  async () => {
    // A blocked target, an ineligible sender or a joined round all end the round in success.
    const ledger = { relayHasAdmission: true, evidence: () => 'e2ee_key_not_sent' }
    const f = await memberApprovalFixture(() => Effect.void, ledger)
    let now = 1_000
    f.ipc.keyDeliveryNow = () => now
    await f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'failed', code: 'e2ee_key_not_sent' }
    ])
    ledger.evidence = () => 'delivered'
    now += KEY_DELIVERY_RETRY_DELAYS[0]
    await f.ipc.memberJoinRequests('team')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'delivered' }
    ])
  }
)

void test(
  'a workspace closed during a key round is reopened and delivered by the next due poll',
  { timeout: 5000 },
  async () => {
    const outcomes = [
      Effect.fail(
        new WorkspaceKeyRoundFailure({
          receive: Result.succeed({}),
          distribution: Result.fail(Object.assign(new Error('synthetic'), { code: 'closed' })),
          reportsAfterSend: Result.succeed({}),
          cursors: {}
        })
      ),
      Effect.void
    ]
    const f = await memberApprovalFixture(() => outcomes.shift() ?? Effect.die('unexpected round'))
    let now = 1_000
    f.ipc.keyDeliveryNow = () => now
    await f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd')
    await f.ipc.keyDeliveryIdle('A', 'team')
    const [closed] = plain((await f.ipc.memberKeyDeliveries('team')).items)
    assert.equal(closed.state, 'failed')
    now += KEY_DELIVERY_RETRY_DELAYS[0]
    await f.ipc.memberJoinRequests('team')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'delivered' }
    ])
  }
)

void test(
  'a delivery round ended by an unexpected exception is not left shown as delivering',
  { timeout: 5000 },
  async (t) => {
    const f = await memberApprovalFixture(() => Effect.void)
    let now = 1_000
    f.ipc.keyDeliveryNow = () => now
    // The daily-log sink fails once, right after the request was marked delivering.
    const info = console.info
    t.after(() => {
      console.info = info
    })
    let broken = true
    console.info = (event, fields) => {
      if (broken && fields?.state === 'delivering') {
        broken = false
        throw new Error('synthetic log sink failure')
      }
    }
    await f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'failed', code: 'e2ee_key_delivery_interrupted' }
    ])
    // Retryable with the usual backoff: the next due poll delivers it.
    now += KEY_DELIVERY_RETRY_DELAYS[0]
    await f.ipc.memberJoinRequests('team')
    await f.ipc.keyDeliveryIdle('A', 'team')
    assert.deepEqual(plain((await f.ipc.memberKeyDeliveries('team')).items), [
      { requestId: approvalRequest, state: 'delivered' }
    ])
  }
)

void test('passive cache inspection stays account/product-window bound without opening a reader or cloud call', async () => {
  const f = await memberIpcFixture()
  const owner = f.makeOwner('A', 'passive-A')
  owner.readers.clear()
  f.setOwner(owner)
  const snapshot = await f.ipc.inspectCachedState('team', 'machine')
  assert.equal(snapshot.accountId, 'A')
  assert.equal(snapshot.workspaceId, 'team')
  assert.equal(snapshot.machineId, 'machine')
  assert.equal(snapshot.activeContentReaders, 0)
  assert.equal(snapshot.cachedExecutionGrants, 0)
  assert.equal(owner.readers.size, 0)
  assert.deepEqual(f.signed, [])
  assert.deepEqual(f.closed, [])
  f.identity.userId = 'B'
  await assert.rejects(f.ipc.inspectCachedState('team', 'machine'), /e2ee_account_mismatch/)
  f.identity.userId = 'A'
  f.setTrusted(false)
  await assert.rejects(f.ipc.inspectCachedState('team', 'machine'), /untrusted sender/)
  f.setTrusted(true)
  await assert.rejects(f.ipc.inspectCachedState('', 'machine'), /e2ee_invalid-input/)
})

void test('account-wide pairing runs from the new device request to an installed invitation on real hosts', async (t) => {
  const { f, approver, newDevice, genesisHash, requester, approving, appended } =
    await accountPairingFixture(t)
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  assert.equal(request.status, 'waiting')
  assert.deepEqual(
    request.workspaces.map((item) => [item.workspaceId, item.state]),
    [[f.workspaceId, 'pending']]
  )
  // The new device has a retained identity but no access yet.
  await assert.rejects(Effect.runPromise(newDevice.host.open(f.workspaceId)))

  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  const [{ deviceId: previewedDeviceId, ...previewed }] = preview.workspaces
  assert.equal(preview.workspaces.length, 1)
  assert.deepEqual(previewed, {
    workspaceId: f.workspaceId,
    name: 'Synthetic encrypted workspace'
  })
  assert.equal(preview.deviceName, 'Synthetic second desktop')
  const result = await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  assert.deepEqual(result.workspaces, [{ workspaceId: f.workspaceId, outcome: 'admitted' }])
  assert.equal(appended.length, 1)

  const joined = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(joined.status, 'joined')
  // The installed invitation opens the workspace with the new device's own identity.
  const opened = await Effect.runPromise(newDevice.host.open(f.workspaceId))
  assert.equal(opened.deviceKind, 'personal')
  assert.equal(opened.deviceId, previewedDeviceId)
  const approverStatus = await Effect.runPromise(approver.host.status(f.workspaceId))
  assert.notEqual(opened.signingPublicKey, approverStatus.signingPublicKey)
  assert.equal(opened.genesisHash, genesisHash)
  // A finished code cannot be used again on either device.
  await assert.rejects(
    Effect.runPromise(approving.inspectAccountPairing(request.pairingString)),
    (error) => error.code === 'pairing-used'
  )
})

void test('the new device opens the paired workspace and asks for its keys right after installing', async (t) => {
  const { f, newDevice, requester, approving, mailboxRequests } = await accountPairingFixture(t)
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  mailboxRequests.length = 0
  const modes = []
  const keyRound = newDevice.host.keyRound
  newDevice.host.keyRound = (...args) => {
    modes.push(args[4])
    return keyRound(...args)
  }
  assert.equal((await Effect.runPromise(requester.accountPairingRequest())).status, 'joined')
  // Like the per-workspace claim: open, refresh and receive this device's own key with
  // its own credential, without waiting for the workspace to be opened later. Reports,
  // distribution and repair wait for a later full round.
  const credential = await Effect.runPromise(newDevice.bootstrap.deviceCredential(f.workspaceId))
  assert.deepEqual(
    mailboxRequests.map((item) => [item.workspaceId, item.credential]),
    [[f.workspaceId, credential]]
  )
  assert.deepEqual(modes, ['receive'])
})

void test('installing an approval reads only the ledger records after the history the request already verified', async (t) => {
  // The request verified the full history from genesis; the claim reuses that verified
  // prefix and downloads only later records instead of paging the whole ledger again.
  const { f, cloud, requester, approving } = await accountPairingFixture(t)
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  const read = cloud.history
  const requests = []
  cloud.history = (input) => {
    requests.push({ ...input })
    return read(input)
  }
  assert.equal((await Effect.runPromise(requester.accountPairingRequest())).status, 'joined')
  assert.ok(requests.length > 0)
  assert.deepEqual(
    requests.filter((input) => input.after === undefined && input.cursor === undefined),
    []
  )
})

void test('approving on a desktop with many workspaces inspects four at a time and keeps their order', async () => {
  // Inspection latency must not grow by one owner turn per workspace, while the
  // approval preview keeps the account's workspace order.
  const listing = blockedApproverListing()
  const done = Effect.runPromise(listing.approverWorkspaces())
  await listing.startedCount(4)
  assert.equal(listing.started.length, 4)
  // Settling one inspection starts the next; later ones settle before earlier ones.
  listing.settle('team-1')
  await listing.startedCount(5)
  listing.settle('team-3')
  await listing.startedCount(6)
  for (const workspaceId of ['team-5', 'team-4', 'team-2', 'team-0']) listing.settle(workspaceId)
  const workspaces = await done
  assert.equal(listing.peak(), 4)
  assert.deepEqual(
    workspaces.map((item) => item.workspaceId),
    listing.hints.map((hint) => hint.workspaceId)
  )
  assert.deepEqual(listing.closed, [])
})

void test('an interrupted approver inspection closes every workspace any concurrent inspection opened', async () => {
  // Pairing must not leave workspaces open that no window reads: settled ones and
  // ones whose inspection was still running are all closed again.
  const listing = blockedApproverListing()
  const fiber = Effect.runFork(listing.approverWorkspaces())
  await listing.startedCount(4)
  listing.settle('team-0')
  listing.settle('team-1')
  await listing.startedCount(6)
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.deepEqual([...listing.closed].sort(), [...listing.started].sort())
})

void test('after a failed first delivery, main retries the account-pairing key on its own timer until the new device holds the current key', async (t) => {
  // Real custody, ledger hosts and reference mailbox on both devices. The approval hands
  // the admitted device to the real E2eeIpc delivery (trackKeyDelivery, distribute-only
  // round, mailbox evidence, due timer); the test never runs a delivery itself.
  let ipcFixture
  const { f, approver, newDevice, genesisHash, cloud, requester, approving } =
    await accountPairingFixture(t, {
      deliverKeys: (workspaceId, requestId, device) =>
        ipcFixture.ipc.trackKeyDelivery('A', workspaceId, requestId, device)
    })
  const genesis = Result.getOrThrow(Bytes.genesisHash(Buffer.from(genesisHash, 'hex')))
  const mailboxScope = Effect.runSync(Scope.make())
  t.after(() => Effect.runPromise(Scope.close(mailboxScope, Exit.void)))
  const mailbox = await Effect.runPromise(
    makeSqliteKeyMailbox({
      path: join(approver.path, 'reference-mailbox.sqlite'),
      mode: 'create',
      genesis,
      ledger: () =>
        Effect.promise(async () => {
          const ledger = await Effect.runPromise(approver.host.ledgerView(f.workspaceId))
          const records = ledger.recordsHex.map((value) => Buffer.from(value, 'hex'))
          return Result.getOrThrow(
            verifyLedger({
              anchor: genesis,
              records,
              checkpoint: { length: records.length, head: hashRecordBytes(records.at(-1)) }
            })
          )
        })
    }).pipe(Scope.provide(mailboxScope))
  )
  const portFor = async (owner) => {
    const device = await Effect.runPromise(owner.custody.openDevice(genesis))
    return Context.get(
      await Effect.runPromise(
        Layer.buildWithScope(
          referenceKeyMailbox(
            mailbox,
            Result.getOrThrow(Bytes.deviceId(device.ledgerSigner.deviceId))
          ),
          mailboxScope
        )
      ),
      KeyMailbox
    )
  }
  const approverPort = await portFor(approver)
  // Envelope storage is refused until `refusing` is cleared; every attempt is recorded.
  let refusing = true
  const puts = []
  const sending = {
    ...approverPort,
    put: (id, frame) => {
      puts.push({ id, frame: Buffer.from(frame).toString('hex') })
      return refusing
        ? Effect.fail(new BackendError({ service: 'KeyMailbox', reason: 'unavailable' }))
        : approverPort.put(id, frame)
    }
  }
  ipcFixture = await memberIpcFixture({
    bootstrap: {
      deviceCredential: (workspaceId) => approver.bootstrap.deviceCredential(workspaceId)
    },
    host: {
      open: (workspaceId) => approver.host.open(workspaceId),
      status: (workspaceId) => approver.host.status(workspaceId),
      ingestLedgerRecords: (workspaceId, page) =>
        approver.host.ingestLedgerRecords(workspaceId, page),
      keyDeliveryTarget: (workspaceId, device) =>
        approver.host.keyDeliveryTarget(workspaceId, device),
      distributeKeys: (workspaceId, port) => approver.host.distributeKeys(workspaceId, port),
      keyDeliveryEvidence: (workspaceId, device, port) =>
        approver.host.keyDeliveryEvidence(workspaceId, device, port),
      // The approver's real host stays open for the rest of the test.
      beginCloseWorkspace: () => Effect.succeed(Effect.void)
    },
    client: { history: (request) => cloud.history(request), mailbox: () => sending }
  })
  let now = 1_000
  ipcFixture.ipc.keyDeliveryNow = () => now
  const clock = fakeKeyDeliveryTimers()
  ipcFixture.ipc.keyDeliveryTimers = clock.timers
  const slot = () => ipcFixture.ipc.keyDelivery.slots.get(`A\n${f.workspaceId}`)
  const approverCredential = await Effect.runPromise(
    approver.bootstrap.deviceCredential(f.workspaceId)
  )
  let desktopPort
  cloud.keyServices = (access) =>
    Effect.promise(async () => {
      assert.notEqual(access.credential, approverCredential)
      desktopPort ??= await portFor(newDevice)
      return { mailbox: () => desktopPort, history: () => cloud.history }
    })

  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  const result = await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  assert.deepEqual(result.workspaces, [{ workspaceId: f.workspaceId, outcome: 'admitted' }])
  await ipcFixture.ipc.keyDeliveryIdle('A', f.workspaceId)
  // The refused store leaves the key unsent; the approval already returned admitted.
  const [[requestId, delivery]] = [...slot().requests]
  assert.match(requestId, /^account-device-[0-9a-f-]{36}$/)
  assert.equal(delivery.state, 'failed')
  assert.equal(delivery.code, 'e2ee_key_not_sent')
  assert.ok(puts.length > 0)
  const firstAttempt = puts.map((item) => ({ ...item }))

  // Admitted and joined is not keyed: the claim's own key round finds no envelope.
  assert.equal((await Effect.runPromise(requester.accountPairingRequest())).status, 'joined')
  const joined = await Effect.runPromise(newDevice.host.open(f.workspaceId))
  assert.equal(joined.hasCurrentKey, false)
  // Exactly the device the verified ledger admitted.
  assert.equal(delivery.device, joined.deviceId)

  // Only the injected clock moves; main's own timer runs the next round.
  refusing = false
  puts.length = 0
  assert.equal(clock.pending.length, 1)
  now += clock.pending[0].ms
  clock.pending.shift().run()
  await ipcFixture.ipc.keyDeliveryIdle('A', f.workspaceId)
  assert.equal(slot().requests.get(requestId).state, 'delivered')
  assert.deepEqual(clock.pending, [])
  // The retry stores the same envelope under the same id: no re-encryption.
  assert.deepEqual(puts.slice(0, firstAttempt.length), firstAttempt)

  await Effect.runPromise(newDevice.host.keyRound(f.workspaceId, () => desktopPort))
  assert.equal((await Effect.runPromise(newDevice.host.status(f.workspaceId))).hasCurrentKey, true)
  const room = { kind: 'meta' }
  const context = {
    protocol: 'loro-streams-crdt-payload-protection',
    version: 2,
    kind: 'update_batch'
  }
  const plaintext = new TextEncoder().encode('synthetic account pairing history')
  const additionalData = new Uint8Array([4, 5, 6])
  const sealed = await Effect.runPromise(
    approver.host.seal(f.workspaceId, { epoch: 0, room, context, plaintext, additionalData })
  )
  assert.deepEqual(
    await Effect.runPromise(
      newDevice.host.openContent(f.workspaceId, { room, context, ...sealed, additionalData })
    ),
    plaintext
  )
})

void test('a newer request for keys already admitted receives the admission still in force', async (t) => {
  const { f, newDevice, requester, approving, appended } = await accountPairingFixture(t)
  const alreadyAdmitted = []
  const approve = async (request) => {
    const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
    alreadyAdmitted.push(preview.workspaces[0].admitted === true)
    return Effect.runPromise(
      approving.approveAccountPairing({
        pairingString: request.pairingString,
        requestId: preview.requestId,
        workspaceIds: [f.workspaceId]
      })
    )
  }
  const earlier = await Effect.runPromise(requester.requestAccountPairing({}))
  assert.deepEqual((await approve(earlier)).workspaces, [
    { workspaceId: f.workspaceId, outcome: 'admitted' }
  ])
  await Effect.runPromise(requester.cancelAccountPairing())
  const newer = await Effect.runPromise(requester.requestAccountPairing({}))
  assert.notEqual(newer.pairingString, earlier.pairingString)
  assert.deepEqual((await approve(newer)).workspaces, [
    { workspaceId: f.workspaceId, outcome: 'admitted' }
  ])
  assert.equal(appended.length, 1)
  assert.deepEqual(alreadyAdmitted, [false, true])
  const joined = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(joined.status, 'joined')
  const opened = await Effect.runPromise(newDevice.host.open(f.workspaceId))
  assert.equal(opened.deviceKind, 'personal')
})

void test('another active device of the same member redelivers a still-valid admission after the original approver was revoked', async (t) => {
  const { f, approver, newDevice, genesisHash, requester, approving, appended, hostFor } =
    await accountPairingFixture(t)
  const approveWith = async (host, request) => {
    const preview = await Effect.runPromise(host.inspectAccountPairing(request.pairingString))
    return Effect.runPromise(
      host.approveAccountPairing({
        pairingString: request.pairingString,
        requestId: preview.requestId,
        workspaceIds: [f.workspaceId]
      })
    )
  }
  const secondApprover = await f.open('apprvr-2')
  const secondRequester = hostFor(secondApprover, 'account-pairing-req2.sqlite')
  const pairSecond = await Effect.runPromise(secondRequester.requestAccountPairing({}))
  assert.deepEqual((await approveWith(approving, pairSecond)).workspaces, [
    { workspaceId: f.workspaceId, outcome: 'admitted' }
  ])
  const secondJoined = await Effect.runPromise(secondRequester.accountPairingRequest())
  assert.equal(secondJoined.status, 'joined')

  const earlier = await Effect.runPromise(requester.requestAccountPairing({}))
  assert.deepEqual((await approveWith(approving, earlier)).workspaces, [
    { workspaceId: f.workspaceId, outcome: 'admitted' }
  ])
  const appendsBeforeRevoke = appended.length

  const genesis = Result.getOrThrow(Bytes.genesisHash(Buffer.from(genesisHash, 'hex')))
  const ledger = await Effect.runPromise(approver.host.ledgerView(f.workspaceId))
  const records = ledger.recordsHex.map((value) => Buffer.from(value, 'hex'))
  const view = Result.getOrThrow(
    verifyLedger({
      anchor: genesis,
      records,
      checkpoint: { head: hashRecordBytes(records.at(-1)), length: records.length }
    })
  )
  const firstSigner = await Effect.runPromise(approver.custody.openDevice(genesis))
  const secondSigner = await Effect.runPromise(secondApprover.custody.openDevice(genesis))
  const revoke = await Effect.runPromise(
    signLedgerRecord(
      Result.getOrThrow(
        prepareLedgerCommand(view, Result.getOrThrow(Bytes.deviceId(secondSigner.deviceId)), {
          _tag: 'RevokeDevice',
          target: Result.getOrThrow(Bytes.deviceId(firstSigner.deviceId))
        })
      ),
      secondSigner.ledgerSigner
    )
  )
  await f.append(approver, genesisHash, Buffer.from(revoke).toString('hex'))

  await Effect.runPromise(requester.cancelAccountPairing())
  const newer = await Effect.runPromise(requester.requestAccountPairing({}))
  assert.notEqual(newer.pairingString, earlier.pairingString)
  const secondApproving = hostFor(secondApprover, 'account-pairing-appr2.sqlite')
  assert.deepEqual((await approveWith(secondApproving, newer)).workspaces, [
    { workspaceId: f.workspaceId, outcome: 'admitted' }
  ])
  assert.equal(appended.length, appendsBeforeRevoke)
  const joined = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(joined.status, 'joined')
  const opened = await Effect.runPromise(newDevice.host.open(f.workspaceId))
  assert.equal(opened.deviceKind, 'personal')
})

void test('an approver retrying a lost append reply publishes nothing once the new device was revoked', async (t) => {
  const { f, approver, genesisHash, cloud, requester, approving } = await accountPairingFixture(t)
  const genesis = Result.getOrThrow(Bytes.genesisHash(Buffer.from(genesisHash, 'hex')))
  const append = cloud.appendRecord
  cloud.appendRecord = (request) =>
    Effect.flatMap(append(request), () =>
      Effect.promise(async () => {
        const ledger = await Effect.runPromise(approver.host.ledgerView(f.workspaceId))
        const records = ledger.recordsHex.map((value) => Buffer.from(value, 'hex'))
        const view = Result.getOrThrow(
          verifyLedger({
            anchor: genesis,
            records,
            checkpoint: { head: hashRecordBytes(records.at(-1)), length: records.length }
          })
        )
        const admitted = Result.getOrThrow(decodeRecord(Buffer.from(request.recordHex, 'hex')))
        const signer = await Effect.runPromise(approver.custody.openDevice(genesis))
        const revoke = await Effect.runPromise(
          signLedgerRecord(
            Result.getOrThrow(
              prepareLedgerCommand(view, Result.getOrThrow(Bytes.deviceId(signer.deviceId)), {
                _tag: 'RevokeDevice',
                target: Result.getOrThrow(
                  Bytes.deviceId(deviceIdOf(admitted.body.operation.keyBundle))
                )
              })
            ),
            signer.ledgerSigner
          )
        )
        await f.append(approver, genesisHash, Buffer.from(revoke).toString('hex'))
      }).pipe(Effect.andThen(Effect.fail(new Error('synthetic lost append reply'))))
    )
  const published = []
  const publish = cloud.pairingPublish
  cloud.pairingPublish = (request) => {
    published.push(request)
    return publish(request)
  }
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  const approve = () =>
    Effect.runPromiseExit(
      approving.approveAccountPairing({
        pairingString: request.pairingString,
        requestId: preview.requestId,
        workspaceIds: [f.workspaceId]
      })
    )
  const notAdmitted = [{ workspaceId: f.workspaceId, outcome: 'not-admitted' }]
  assert.deepEqual((await approve()).value?.workspaces, notAdmitted)
  cloud.appendRecord = append
  assert.deepEqual((await approve()).value?.workspaces, notAdmitted)
  assert.deepEqual(
    published.flatMap((item) => item.invitations.map((invitation) => invitation.workspaceId)),
    []
  )
  assert.notEqual((await Effect.runPromise(requester.accountPairingRequest())).status, 'joined')
})

void test('an unrelated unfinished per-workspace pairing blocks only that workspace, with a clear state', async (t) => {
  const { f, approver, newDevice, genesisHash, requester, approving } =
    await accountPairingFixture(t)
  // The new device already started the per-workspace exchange from another offer.
  const offer = await Effect.runPromise(approver.host.personalPairingOffer(f.workspaceId))
  await Effect.runPromise(newDevice.bootstrap.preparePersonalJoin(offer))
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  const state = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(state.status, 'waiting')
  assert.deepEqual(
    state.workspaces.map((item) => [item.workspaceId, item.state]),
    [[f.workspaceId, 'blocked']]
  )
  // The unfinished exchange is kept, not overwritten.
  const pending = await Effect.runPromise(newDevice.bootstrap.pendingPersonalJoin(f.workspaceId))
  assert.equal(pending.offer.pairingSessionId, offer.pairingSessionId)
  void genesisHash
})

void test('account pairing keeps a control-page observation made before approval when the joined history is newer', async (t) => {
  const { f, approver, newDevice, genesisHash, requester, approving } =
    await accountPairingFixture(t)
  // The desktop opened the control page before it joined and verified the
  // server's genesis. That observation is durable local evidence.
  const storage = new ObservedLedgerStorage()
  const observed = appendLedgerHistory(
    null,
    {
      workspaceId: f.workspaceId,
      genesisHash,
      startIndex: 0,
      recordsHex: [
        (await Effect.runPromise(approver.host.ledgerView(f.workspaceId))).recordsHex[0]
      ],
      checkpoint: { length: 1, headHash: genesisHash },
      position: `p1:${f.workspaceId}:1:source:0`,
      nextCursor: null
    },
    { workspaceId: f.workspaceId, genesisHash, localPin: null }
  )
  assert.equal(observed.view.length, 1)
  assert.equal(retainObservedLedgerTip(storage, newDevice.accountId, f.workspaceId, observed), true)
  assert.equal(readObservedLedgerTip(storage, newDevice.accountId, f.workspaceId).length, 1)

  // Approval admits the desktop at a later position; the join installs from the
  // complete verified history (approval v2, no snapshot invitation).
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  assert.equal((await Effect.runPromise(requester.accountPairingRequest())).status, 'joined')
  assert.equal((await Effect.runPromise(newDevice.host.open(f.workspaceId))).deviceKind, 'personal')

  // The control page publishes that host view; it extends the earlier observation,
  // so the page must not claim a rollback or fork.
  const published = hostLedgerHistory(
    await Effect.runPromise(newDevice.host.ledgerView(f.workspaceId))
  )
  assert.equal(published.view.length, 3)
  assert.equal(published.records.length, published.view.length)
  assert.equal(
    retainObservedLedgerTip(storage, newDevice.accountId, f.workspaceId, published),
    true
  )
  assert.equal(readObservedLedgerTip(storage, newDevice.accountId, f.workspaceId).length, 3)

  // The approved desktop still receives the current epoch key. A later key
  // round, not the control-page read, installs it.
  const genesis = Result.getOrThrow(Bytes.genesisHash(Buffer.from(genesisHash, 'hex')))
  const mailboxScope = Effect.runSync(Scope.make())
  t.after(() => Effect.runPromise(Scope.close(mailboxScope, Exit.void)))
  const mailbox = await Effect.runPromise(
    makeSqliteKeyMailbox({
      path: join(newDevice.path, 'reference-mailbox.sqlite'),
      mode: 'create',
      genesis,
      ledger: () =>
        Effect.promise(async () => {
          const ledger = await Effect.runPromise(approver.host.ledgerView(f.workspaceId))
          const records = ledger.recordsHex.map((value) => Buffer.from(value, 'hex'))
          return Result.getOrThrow(
            verifyLedger({
              anchor: genesis,
              records,
              checkpoint: { length: records.length, head: hashRecordBytes(records.at(-1)) }
            })
          )
        })
    }).pipe(Scope.provide(mailboxScope))
  )
  const approverDevice = await Effect.runPromise(approver.custody.openDevice(genesis))
  const desktopDevice = await Effect.runPromise(newDevice.custody.openDevice(genesis))
  const approverMailbox = Context.get(
    await Effect.runPromise(
      Layer.buildWithScope(
        referenceKeyMailbox(
          mailbox,
          Result.getOrThrow(Bytes.deviceId(approverDevice.ledgerSigner.deviceId))
        ),
        mailboxScope
      )
    ),
    KeyMailbox
  )
  const desktopMailbox = Context.get(
    await Effect.runPromise(
      Layer.buildWithScope(
        referenceKeyMailbox(
          mailbox,
          Result.getOrThrow(Bytes.deviceId(desktopDevice.ledgerSigner.deviceId))
        ),
        mailboxScope
      )
    ),
    KeyMailbox
  )
  await Effect.runPromise(approver.host.keyRound(f.workspaceId, () => approverMailbox))
  await Effect.runPromise(newDevice.host.keyRound(f.workspaceId, () => desktopMailbox))
  assert.equal((await Effect.runPromise(newDevice.host.status(f.workspaceId))).hasCurrentKey, true)

  // A conflicting earlier observation remains blocking evidence, not repair.
  const conflicting = new ObservedLedgerStorage()
  conflicting.setItem(
    `lody-e2ee-observed-ledger:${encodeURIComponent(newDevice.accountId)}:${encodeURIComponent(f.workspaceId)}:1:${'00'.repeat(32)}`,
    JSON.stringify({ genesisHash, headHash: '00'.repeat(32), length: 1 })
  )
  assert.throws(
    () => retainObservedLedgerTip(conflicting, newDevice.accountId, f.workspaceId, published),
    /Ledger history changed/
  )
})

void test(
  'member key delivery and claim transitions are logged under a short request tag, never the request id',
  { timeout: 20_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const submitted = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin(
      'team',
      submitted.requestId,
      'explicit',
      submitted.keyPackageHex
    )
    await f.approver.keyDeliveryIdle('acc1', 'team')
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, true)
    const trail = f.logs.map(([event, fields]) => `${event}:${fields.state}:${fields.phase ?? ''}`)
    assert.deepEqual(trail, [
      '[E2EE] key-delivery:pending:',
      '[E2EE] key-delivery:delivering:',
      '[E2EE] key-delivery:delivered:',
      '[E2EE] member-claim:committed:ready'
    ])
    assert.ok(f.logs.every(([, fields]) => /^[0-9a-f]{12}$/.test(fields.request)))
    assert.ok(!JSON.stringify(f.logs).includes(submitted.requestId))
  }
)

void test(
  'email join requests always refuse unattended automatic mode and wait for explicit approval',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const submitted = await f.submit()
    await f.approver.memberJoinRequests('team')
    const stored = f.requests.get(submitted.requestId)
    const genuine = stored.offer
    const before = f.records.length
    // Neither forged invitations nor a genuine signed email offer can bypass explicit approval.
    for (const candidate of [
      undefined,
      relaySignedOffer(genuine),
      { ...genuine, expiresAt: genuine.expiresAt - 1 },
      genuine
    ]) {
      stored.offer = candidate
      await assert.rejects(
        f.approver.approveMemberJoin(
          'team',
          submitted.requestId,
          'automatic',
          submitted.keyPackageHex
        ),
        /e2ee_invalid-input/
      )
      assert.equal(f.records.length, before)
    }
    // The applicant stays listed, and an administrator's explicit approval admits it.
    assert.equal(
      JSON.stringify(
        (await f.approver.memberJoinRequests('team')).items.map((item) => item.requestId)
      ),
      JSON.stringify([submitted.requestId])
    )
    assert.equal(
      (
        await f.approver.approveMemberJoin(
          'team',
          submitted.requestId,
          'explicit',
          submitted.keyPackageHex
        )
      ).admitted,
      true
    )
    await f.approver.keyDeliveryIdle('acc1', 'team')
  }
)

void test(
  'an email invitation admits one applicant: another account presenting its token is refused',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const first = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin('team', first.requestId, 'explicit', first.keyPackageHex)
    await f.approver.keyDeliveryIdle('acc1', 'team')
    const before = f.records.length
    // The relay replays the same invitation for another account's keys.
    const other = await f.addMember('thr', 3, f.offer)
    assert.equal(other.submitted.requestId, first.requestId)
    await assert.rejects(
      f.approver.approveMemberJoin(
        'team',
        other.submitted.requestId,
        'automatic',
        other.submitted.keyPackageHex
      ),
      /e2ee_invalid-input/
    )
    await assert.rejects(
      f.approver.approveMemberJoin(
        'team',
        other.submitted.requestId,
        'explicit',
        other.submitted.keyPackageHex
      ),
      /e2ee_conflict/
    )
    assert.equal(f.records.length, before)
  }
)

void test(
  'an approval that may still be appended is not refused until another record takes its place',
  { timeout: 30_000 },
  async (t) => {
    let offline = false
    const f = await twoDeviceMemberJoin(t, {
      latency: (name) =>
        name === 'appendRecord' && offline ? Effect.fail(new Error('offline')) : Effect.void
    })
    await f.approver.open('team')
    const first = await f.submit()
    const others = [await f.addMember('m2', 3), await f.addMember('m3', 4)]
    const approve = ({ requestId, keyPackageHex }) =>
      f.approver.approveMemberJoin('team', requestId, 'explicit', keyPackageHex)
    await f.approver.memberJoinRequests('team')
    // The first approval also appends the record that precedes every admission.
    await approve(others[0].submitted)
    offline = true
    await assert.rejects(approve(first))
    assert.equal((await f.approver.rejectMemberJoin('team', first.requestId)).state, 'allowed')
    assert.equal(f.requests.get(first.requestId).state, 'pending')
    offline = false
    await approve(others[1].submitted)
    assert.equal((await f.approver.rejectMemberJoin('team', first.requestId)).state, 'rejected')
    await f.approver.keyDeliveryIdle('acc1', 'team')
  }
)

void test(
  'a full or unpaid workspace signs no approval, and one signed before stays allowed',
  { timeout: 30_000 },
  async (t) => {
    let seats = {}
    let offline = false
    const f = await twoDeviceMemberJoin(t, {
      latency: (name) =>
        name === 'appendRecord' && offline ? Effect.fail(new Error('offline')) : Effect.void,
      seats: () => seats
    })
    await f.approver.open('team')
    const first = await f.submit()
    const [second, third, fourth] = [
      (await f.addMember('m2', 3)).submitted,
      (await f.addMember('m3', 4)).submitted,
      (await f.addMember('m4', 5)).submitted
    ]
    const approve = ({ requestId, keyPackageHex }) =>
      f.approver.approveMemberJoin('team', requestId, 'explicit', keyPackageHex)
    const refuse = async ({ requestId }) =>
      (await f.approver.rejectMemberJoin('team', requestId)).state
    await f.approver.memberJoinRequests('team')
    // The first approval also appends the record that precedes every admission.
    await approve(second)
    const before = f.records.length
    seats = { memberLimitReached: true }
    await assert.rejects(approve(first), /e2ee_conflict/)
    assert.equal(f.records.length, before)
    assert.equal(await refuse(first), 'rejected')
    seats = { paymentAction: 'payment_required' }
    await assert.rejects(approve(third), /e2ee_conflict/)
    assert.equal(f.records.length, before)
    assert.equal(await refuse(third), 'rejected')
    // The relay may keep a signed approval and only say that the workspace is full.
    seats = {}
    offline = true
    await assert.rejects(approve(fourth))
    seats = { memberLimitReached: true }
    assert.equal(await refuse(fourth), 'allowed')
    await f.approver.keyDeliveryIdle('acc1', 'team')
  }
)

void test(
  "a listed request that carries another request's package is left out",
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const first = await f.submit()
    const second = (await f.addMember('m2', 3)).submitted
    f.requests.get(second.requestId).keyPackageHex = first.keyPackageHex
    const { items } = await f.approver.memberJoinRequests('team')
    assert.deepEqual([...items.map((item) => item.requestId)], [first.requestId])
  }
)

void test(
  'an approval already appended to the verified ledger is answered allowed even against a dishonest relay',
  { timeout: 30_000 },
  async (t) => {
    let armDropAfterAppend = false
    let dropRefreshOnce = false
    let dropMemberReadOnce = false
    let rejectCalls = 0
    const f = await twoDeviceMemberJoin(t, {
      latency: (name, meta) => {
        if (meta?.device !== 'owner') return Effect.void
        if (name === 'memberReject') {
          rejectCalls++
          return Effect.void
        }
        if (name === 'appendRecord' && armDropAfterAppend) {
          armDropAfterAppend = false
          dropRefreshOnce = true
          dropMemberReadOnce = true
          return Effect.void
        }
        if (name === 'history' && dropRefreshOnce) {
          dropRefreshOnce = false
          return Effect.fail(new Error('offline'))
        }
        if (name === 'memberRead' && dropMemberReadOnce) {
          dropMemberReadOnce = false
          return Effect.fail(new Error('offline'))
        }
        return Effect.void
      }
    })
    await f.approver.open('team')
    const first = await f.submit()
    const prefix = await f.addMember('m2', 3)
    const approve = ({ requestId, keyPackageHex }) =>
      f.approver.approveMemberJoin('team', requestId, 'explicit', keyPackageHex)
    await f.approver.memberJoinRequests('team')
    // The first approval appends the writer-prefix record that precedes every admission.
    await approve(prefix.submitted)
    const beforeRecords = f.records.length
    // The signed admission lands on the relay, but the follow-up refresh and read-back both fail,
    // leaving the local ledger at previousHash until rejectMemberJoin refreshes it.
    armDropAfterAppend = true
    await assert.rejects(approve(first))
    assert.equal(f.records.length, beforeRecords + 1)
    assert.equal(dropRefreshOnce, false)
    assert.equal(dropMemberReadOnce, false)
    // Simulate a dishonest relay that still treats the already-admitted request as pending and
    // would return 'rejected' if memberReject were called.
    f.requests.get(first.requestId).state = 'pending'
    // First call: head advances past previousHash during refresh, but requestId is now in members.
    assert.equal((await f.approver.rejectMemberJoin('team', first.requestId)).state, 'allowed')
    // Second call: local ledger is already synced forward past previousHash with requestId active.
    assert.equal((await f.approver.rejectMemberJoin('team', first.requestId)).state, 'allowed')
    assert.equal(rejectCalls, 0)
    assert.equal(f.requests.get(first.requestId).state, 'pending')
    await f.approver.keyDeliveryIdle('acc1', 'team')
  }
)

void test('preload admits every renderer-facing E2EE IPC method', async () => {
  // Preload lists the E2EE methods it admits; every `@IpcMethod()` must be on it,
  // or the renderer cannot call a method the product already uses (#2204 shipped
  // the account pairing methods without it).
  const methods = []
  await load(
    '../ipc/services/e2ee-ipc.ts',
    e2eeIpcDependencies({}, new EventEmitter(), (name) => methods.push(name))
  )
  assert.ok(methods.includes('requestAccountPairing'))
  assert.deepEqual(
    methods.filter((method) => !isIpcInvokeChannel(`e2ee.${method}`)),
    []
  )
})

void test('a brand-new desktop gets a pairing code for a workspace another device created', async (t) => {
  const submitted = []
  const { ipc, hints, genesisHash } = await newDesktopAccountPairing(t, (request) =>
    Effect.sync(() => {
      submitted.push(request)
      return {
        requestId: 'request-1',
        status: 'pending',
        deviceName: request.deviceName,
        approximateLocation: null,
        requestedAt: Date.now(),
        expiresAt: request.expiresAt
      }
    })
  )
  // The renderer first asks for a retained request, then starts one.
  assert.equal(await ipc.accountPairingRequest(hints), null)
  const state = await ipc.requestAccountPairing({}, hints)
  assert.equal(state.status, 'waiting')
  assert.match(state.pairingString, /\S/)
  assert.deepEqual(state.workspaces, [
    { workspaceId: 'workspace', name: 'Phone workspace', state: 'pending', approval: 'waiting' }
  ])
  assert.deepEqual(
    submitted.map((request) => request.workspaces),
    [[{ workspaceId: 'workspace', genesisHash }]]
  )
})

void test('IPC requestAccountPairing decouples preserveExisting from multi-workspace hints and optional workspaceId', async (t) => {
  const phone = await nativeAccountFixture(t)
  const first = await createAccountWorkspace(phone.api, 'workspace-a')
  const second = await createAccountWorkspace(phone.api, 'workspace-b')
  const ledgerPage = async (workspaceId) => {
    const genesisHash =
      workspaceId === 'workspace-a' ? first.creation.genesisHashHex : second.creation.genesisHashHex
    const ledger = await phone.api.withDesktopE2eeAccount(
      (owner) => owner.host.ledgerView(workspaceId),
      workspaceId
    )
    return {
      workspaceId,
      genesisHash,
      startIndex: 0,
      recordsHex: ledger.recordsHex,
      checkpoint: { length: ledger.status.length, headHash: ledger.status.headHash },
      position: `p1:${workspaceId}:${ledger.status.length}:source-${ledger.status.length}:0`,
      nextCursor: null
    }
  }
  const submitted = []
  const declined = []
  const desktop = await nativeAccountFixture(t)
  const client = {
    history: ({ workspaceId }) => Effect.promise(() => ledgerPage(workspaceId)),
    joinSource: (workspaceId) =>
      LedgerJoinSource.of({
        readRecords: (fromIndex, limit) =>
          Effect.promise(async () => {
            const page = await ledgerPage(workspaceId)
            const sliced = page.recordsHex
              .slice(fromIndex, fromIndex + limit)
              .map((entry) => new Uint8Array(Buffer.from(entry, 'hex')))
            return {
              records: sliced,
              tip: {
                length: page.checkpoint.length,
                head: Result.getOrThrow(
                  Bytes.recordHash(new Uint8Array(Buffer.from(page.checkpoint.headHash, 'hex')))
                )
              },
              nextOffset: page.position
            }
          }),
        readSnapshot: () => Effect.fail(new LedgerLogError({}))
      }),
    pairingSubmit: (request) =>
      Effect.sync(() => {
        submitted.push(request)
        return {
          requestId: `request-${submitted.length}`,
          status: 'pending',
          deviceName: request.deviceName,
          approximateLocation: null,
          requestedAt: Date.now(),
          expiresAt: request.expiresAt
        }
      }),
    pairingRead: ({ lookupId }) =>
      Effect.sync(() => {
        const index = submitted.findIndex((request) => request.lookupId === lookupId)
        return index < 0
          ? null
          : { ...submitted[index], requestId: `request-${index + 1}`, status: 'pending' }
      }),
    pairingDecline: ({ requestId }) => Effect.sync(() => void declined.push(requestId)),
    pairingClaim: () => Effect.succeed({ status: 'pending', approvals: [] })
  }
  const sender = Object.assign(new EventEmitter(), {
    id: 32,
    isDestroyed: () => false,
    send: () => {}
  })
  const { E2eeIpc } = await load(
    '../ipc/services/e2ee-ipc.ts',
    e2eeIpcDependencies(
      {
        ...desktop.api,
        desktopE2eeCloudClient: async () => ({ accountId: 'acc1', client }),
        desktopAccountPairingDatabase: (accountId) =>
          join(desktop.directory, `account-pairing-${accountId}.sqlite`)
      },
      sender
    )
  )
  const ipc = new E2eeIpc()
  const hints = [
    { workspaceId: 'workspace-a', name: 'Alpha', genesisHash: first.creation.genesisHashHex },
    { workspaceId: 'workspace-b', name: 'Beta', genesisHash: second.creation.genesisHashHex }
  ]
  const makeCode = (fillByte) => {
    const secret = new Uint8Array(16).fill(fillByte)
    const keys = Result.getOrThrow(derivePairingKeys(secret))
    const lookupId = Buffer.from(keys.lookupId).toString('hex')
    disposePairingKeys(keys)
    const pairingString = formatPairingString(Result.getOrThrow(encodePairingSecret(secret)))
    secret.fill(0)
    return { pairingString, lookupId }
  }
  const codeOne = makeCode(11)
  const codeTwo = makeCode(22)

  // Account-wide external link confirmation passes preserveExisting across 2+ workspaces.
  const allState = await ipc.requestAccountPairing(
    { pairingString: codeOne.pairingString, preserveExisting: true },
    hints
  )
  assert.equal(allState.status, 'waiting')
  assert.deepEqual(allState.workspaces.map((w) => w.workspaceId).sort(), [
    'workspace-a',
    'workspace-b'
  ])
  // Another preserveExisting request refuses with pairing-elsewhere while codeOne is open.
  await assert.rejects(
    ipc.requestAccountPairing(
      { pairingString: codeTwo.pairingString, preserveExisting: true },
      hints
    ),
    { message: 'e2ee_pairing-elsewhere' }
  )
  // Cancelling with a non-matching lookupId preserves codeOne; matching lookupId cancels it.
  await ipc.cancelAccountPairing({ expectedLookupId: codeTwo.lookupId })
  assert.deepEqual(declined, [])
  assert.equal((await ipc.accountPairingRequest(hints))?.status, 'waiting')
  await ipc.cancelAccountPairing({ expectedLookupId: codeOne.lookupId })
  assert.equal(declined.length, 1)
  assert.equal((await ipc.accountPairingRequest(hints))?.status, 'expired')

  // Automatic pairing passes workspaceId explicitly and scopes to that single workspace.
  const singleState = await ipc.requestAccountPairing(
    {
      pairingString: codeTwo.pairingString,
      preserveExisting: true,
      workspaceId: 'workspace-b'
    },
    [hints[1]]
  )
  assert.deepEqual(
    singleState.workspaces.map((w) => w.workspaceId),
    ['workspace-b']
  )
})

for (const code of ['pairing-unavailable', 'pairing-rate-limited'])
  void test(`a relay refusal (${code}) reaches the new desktop's UI with its reason`, async (t) => {
    const refusal = Object.assign(new Error('synthetic private relay cause'), { code })
    const { ipc, hints } = await newDesktopAccountPairing(t, () => Effect.fail(refusal))
    await assert.rejects(ipc.requestAccountPairing({}, hints), (error) => {
      assert.equal(error.message, `e2ee_${code}`)
      assert.equal(ipc.pairingFailure, refusal)
      return true
    })
  })

// Critical path from the approval result: approver calls until its envelope `put`, one
// member claim that just missed it plus the 3 s cadence, then the claim that installs.
void test(
  'an admitted member is ready within 30 s of the approval result on the critical path',
  { timeout: 20_000 },
  async (t) => {
    const calls = { owner: [], member: [] }
    let held
    let reachedPut
    const f = await twoDeviceMemberJoin(t, {
      latency: (name, { device }) => {
        calls[device].push(name)
        if (!(held && device === 'owner' && name === 'mailbox.put')) return Effect.void
        reachedPut.resolve()
        return Effect.promise(() => held.promise)
      }
    })
    await f.approver.open('team')
    // The approver has already run full key rounds, as after earlier pairings.
    await f.approver.refresh('team')
    const submitted = await f.submit()
    await f.approver.memberJoinRequests('team')
    held = deferredMember()
    reachedPut = deferredMember()
    const approvalStart = calls.owner.length
    await f.approver.approveMemberJoin(
      'team',
      submitted.requestId,
      'explicit',
      submitted.keyPackageHex
    )
    await reachedPut.promise
    const approval = calls.owner.slice(approvalStart)
    const toPut = approval.length - approval.lastIndexOf('memberRead') - 1
    // The member's first committed claim accepts the verified history; a later retry
    // runs just before the envelope exists and misses it.
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, false)
    calls.member = []
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, false)
    const missed = calls.member.length
    held.resolve()
    await f.approver.keyDeliveryIdle('acc1', 'team')
    calls.member = []
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, true)
    const installing = claimCalls(calls.member)
    // Off the ready path, main still flushes the member's installation report and then
    // releases the workspace the claim opened.
    await f.joiner.memberSettleIdle('member', 'team')
    assert.ok(calls.member.slice(installing).includes('mailbox.report'))
    assert.equal(
      await f.memberApi.withDesktopE2eeAccount(
        (account) => Effect.succeed(account.readers.has('team')),
        'team',
        false
      ),
      false
    )
    const seconds = (toPut + missed + installing) * RELAY_CALL_S + TOKEN_MINT_S + 3
    t.diagnostic(
      `to put ${toPut}, missed claim ${missed}, installing claim ${installing}: about ${seconds.toFixed(1)} s`
    )
    assert.ok(seconds <= 30, `about ${seconds.toFixed(1)} s from approval to ready`)
  }
)

// At ~1.3 s per relay call (B on-site run22: 36 serial mailbox calls, 47.7 s) only about
// ten round trips fit beside the rest of J07/continue's 60 s window.
void test(
  'a full key round reaches every other device in a bounded number of serial relay round trips',
  { timeout: 120_000 },
  async (t) => {
    let path
    const calls = []
    const f = await rotatedTeam(
      t,
      (name, { device }) => {
        if (!path || device !== 'owner' || !name.startsWith('mailbox.')) return Effect.void
        calls.push(name)
        // A relay call suspends its fiber, as a network round trip does.
        return Effect.andThen(path.call(), Effect.yieldNow)
      },
      {
        beforeRotate: () => {
          path = criticalPath(t)
        }
      }
    )
    await f.approver.refresh('team')
    const tally = Object.entries(
      calls.reduce((counts, name) => ({ ...counts, [name]: (counts[name] ?? 0) + 1 }), {})
    )
    t.diagnostic(`round trips ${path.longest()} of ${calls.length} calls: ${tally.join(' ')}`)
    assert.equal(calls.filter((name) => name === 'mailbox.put').length, 5)
    assert.ok(path.longest() <= 10, `${path.longest()} serial mailbox round trips`)
  }
)

void test(
  'a delivery refused during a concurrent round stays pending with its original while the other devices are delivered',
  { timeout: 120_000 },
  async (t) => {
    let watching = false
    let refusing = true
    let refused
    const puts = []
    const f = await rotatedTeam(
      t,
      (name, { device, args }) => {
        if (!watching || device !== 'owner' || name !== 'mailbox.put') return Effect.void
        const [slot, frame] = args
        puts.push({ slot, frame: Buffer.from(frame).toString('hex') })
        refused ??= puts.at(-1)
        return refusing && slot === refused.slot
          ? Effect.fail(new BackendError({ service: 'KeyMailbox', reason: 'conflict' }))
          : Effect.yieldNow
      },
      {
        beforeRotate: () => {
          watching = true
        }
      }
    )
    refusing = false
    assert.equal(new Set(puts.map((put) => put.slot)).size, 5)
    // The next round re-sends only the refused task, with its exact original ciphertext.
    puts.length = 0
    await f.approver.refresh('team')
    assert.deepEqual(puts, [refused])
    puts.length = 0
    await f.approver.refresh('team')
    assert.deepEqual(puts, [])
  }
)

/** `desktop` is a joined member's desktop that holds the current key. Two members join after
 * it: the first got its key from the approver; the second is admitted, but the approver's
 * sends never arrive and nobody retries them. `desktop` has sent neither of them anything. */
async function teamWithKeylessDevice(t) {
  const calls = []
  let refusing
  let lagging = false
  const f = await twoDeviceMemberJoin(t, {
    reportedStatus: (value) => (lagging ? { ...value, status: 'NeedsEnvelope' } : value),
    latency: (name, { device, args }) =>
      Effect.suspend(() => {
        calls.push({ name, device, frame: name === 'mailbox.put' ? Buffer.from(args[1]) : null })
        return refusing?.(name, device)
          ? Effect.fail(new BackendError({ service: 'KeyMailbox', reason: 'unavailable' }))
          : Effect.void
      })
  })
  f.approver.keyDeliveryTimers = fakeKeyDeliveryTimers().timers
  await f.approver.open('team')
  const approve = async (requestId) => {
    const { items } = await f.approver.memberJoinRequests('team')
    const reviewed = items.find((item) => item.requestId === requestId).keyPackageHex
    await f.approver.approveMemberJoin('team', requestId, 'explicit', reviewed)
    await f.approver.keyDeliveryIdle('acc1', 'team')
  }
  const join = async (ipc, { requestId }, accountId) => {
    await approve(requestId)
    assert.equal((await ipc.claimMemberJoin('team', requestId)).ready, true)
    await ipc.memberSettleIdle(accountId, 'team')
  }
  await join(f.joiner, await f.submit(), 'member')
  const served = await f.addMember('m3', 11)
  await join(served.ipc, served.submitted, 'm3')
  refusing = (name, device) => name === 'mailbox.put' && device === 'owner'
  const keyless = await f.addMember('m2', 10)
  const keylessRequest = keyless.submitted.requestId
  await approve(keylessRequest)
  const claim = () => keyless.ipc.claimMemberJoin('team', keylessRequest)
  assert.equal((await claim()).ready, false)
  const { device } = f.approver.keyDelivery.slots.get('acc1\nteam').requests.get(keylessRequest)
  const clock = fakeKeyDeliveryTimers()
  const time = { now: 1_000_000 }
  f.joiner.keyDeliveryTimers = clock.timers
  f.joiner.keyDeliveryNow = () => time.now
  calls.length = 0
  return {
    ...f,
    desktop: f.joiner,
    claim,
    time,
    waiting: clock.pending,
    /** Runs the waiting background round to its end and returns this desktop's requests. */
    async round() {
      calls.length = 0
      assert.deepEqual(
        clock.pending.map((timer) => timer.ms),
        [30_000]
      )
      clock.pending.shift().run()
      await f.joiner.openKeyRoundIdle('member', 'team')
      return calls.filter((call) => call.device === 'member').map((call) => call.name)
    },
    requests: () => calls.filter((call) => call.device === 'member').map((call) => call.name),
    /** Whether each envelope this desktop sent names the keyless device as its recipient. */
    sentToKeyless: () =>
      calls
        .filter((call) => call.device === 'member' && call.frame)
        .map((call) => call.frame.includes(Buffer.from(device, 'hex'))),
    refuse: (next) => {
      refusing = next
    },
    /** From now on the relay claims that every device still needs its key. */
    lagMailbox: () => {
      lagging = true
    },
    keylessRequest
  }
}

void test(
  'an open desktop sends the current key to a device whose approver never delivered it',
  { timeout: 60_000 },
  async (t) => {
    const f = await teamWithKeylessDevice(t)
    await f.desktop.open('team')
    assert.deepEqual(f.requests(), [])
    const requests = await f.round()
    t.diagnostic(`one device missing: ${requests.join(' ')}`)
    assert.deepEqual(f.sentToKeyless(), [true], 'the member who already has the key gets nothing')
    assert.equal((await f.claim()).ready, true)
  }
)

void test(
  'an open desktop sends no key to a device removed since its last ledger refresh, even if the relay asks for one',
  { timeout: 60_000 },
  async (t) => {
    const f = await teamWithKeylessDevice(t)
    await f.desktop.open('team')
    const listed = await f.desktop.refresh('team', { keyMode: 'none' })
    await f.approver.removeMember('team', f.keylessRequest)
    f.lagMailbox()
    await f.round()
    assert.ok((await f.desktop.status('team')).length > listed.length)
    assert.deepEqual(f.sentToKeyless(), [false], 'sends only to the member still in the ledger')
  }
)

void test(
  'an open desktop checks for missing keys at most once per ten minutes, however often it opens or fails',
  { timeout: 60_000 },
  async (t) => {
    const f = await teamWithKeylessDevice(t)
    const interval = 10 * 60_000
    await f.desktop.open('team')
    await f.desktop.close('team')
    assert.deepEqual(await f.round(), [], 'a closed workspace sends nothing and spends no interval')
    await f.desktop.open('team')
    await f.desktop.open('team')
    f.refuse((name, device) => name === 'history' && device === 'member')
    assert.deepEqual(await f.round(), ['history'], 'a failed ledger refresh sends nothing')
    f.refuse(undefined)
    f.time.now += interval - 1
    await f.desktop.open('team')
    assert.deepEqual(f.waiting, [], 'a failed round still spends the interval')
    f.time.now += 1
    await f.desktop.open('team')
    await f.round()
    assert.deepEqual(f.sentToKeyless(), [true])
    assert.equal((await f.claim()).ready, true)
    f.time.now += interval
    await f.desktop.open('team')
    const idle = await f.round()
    t.diagnostic(`nothing missing: ${idle.join(' ')}`)
    assert.deepEqual(f.sentToKeyless(), [])
  }
)

void test(
  'a member accepted before a rotation is ready only with the current epoch key, never the old one',
  { timeout: 30_000 },
  async (t) => {
    let held
    const f = await twoDeviceMemberJoin(t, {
      latency: (name, { device }) =>
        held && device === 'owner' && name === 'mailbox.put'
          ? Effect.promise(() => held.promise)
          : Effect.void
    })
    await f.approver.open('team')
    const submitted = await f.submit()
    await f.approver.memberJoinRequests('team')
    held = deferredMember()
    await f.approver.approveMemberJoin(
      'team',
      submitted.requestId,
      'explicit',
      submitted.keyPackageHex
    )
    // Accepted locally while the epoch 0 envelope is still on its way.
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, false)
    const release = held
    held = undefined
    release.resolve()
    await f.approver.keyDeliveryIdle('acc1', 'team')
    // Before the member's next claim, another member joins and is removed, and the
    // required rotation publishes epoch 1.
    const other = await f.addMember('thr', 3)
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin(
      'team',
      other.submitted.requestId,
      'explicit',
      other.submitted.keyPackageHex
    )
    await f.approver.keyDeliveryIdle('acc1', 'team')
    await f.approver.removeMember('team', other.submitted.requestId)
    await f.approver.updateKeys('team')
    const epoch = async (api) =>
      (await api.withDesktopE2eeAccount((account) => account.host.status('team'), 'team', false))
        .epoch
    assert.equal(await epoch(f.ownerApi), 1)
    let claimed = await f.joiner.claimMemberJoin('team', submitted.requestId)
    for (let attempt = 0; !claimed.ready && attempt < 3; attempt++)
      claimed = await f.joiner.claimMemberJoin('team', submitted.requestId)
    assert.equal(claimed.ready, true)
    await f.joiner.memberSettleIdle('member', 'team')
    assert.equal(await epoch(f.memberApi), 1)
  }
)

void test(
  'a fast-path claim whose relay history is still paging after 256 pages is not ready',
  { timeout: 30_000 },
  async () => {
    let pages = 0
    let ingested = 0
    const f = await memberIpcFixture({
      bootstrap: { acceptedMemberJoin: () => Effect.succeed(approvalRequest) },
      client: {
        // A 257th page always follows: the local ledger cannot be confirmed current.
        history: () =>
          Effect.sync(() => ({ checkpoint: {}, nextCursor: `page-${++pages}`, recordsHex: [] })),
        mailbox: () => ({}),
        staging: () => ({})
      },
      host: {
        status: () => Effect.succeed({ hasCurrentKey: true, position: 'p1:team:1:fixture' }),
        ingestLedgerRecords: () =>
          Effect.sync(() => {
            ingested++
          }),
        receiveKeys: () => Effect.void
      }
    })
    const claimed = await f.ipc.claimMemberJoin('team', approvalRequest)
    assert.equal(ingested, 256)
    assert.deepEqual({ ...claimed }, { ready: false, state: 'committed' })
  }
)

void test(
  'access loss during the fast-path catch-up removes the local workspace',
  { timeout: 30_000 },
  async (t) => {
    let held
    const f = await twoDeviceMemberJoin(t, {
      latency: (name, { device }) =>
        held && device === 'owner' && name === 'mailbox.put'
          ? Effect.promise(() => held.promise)
          : Effect.void
    })
    await f.approver.open('team')
    const submitted = await f.submit()
    await f.approver.memberJoinRequests('team')
    held = deferredMember()
    await f.approver.approveMemberJoin(
      'team',
      submitted.requestId,
      'explicit',
      submitted.keyPackageHex
    )
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, false)
    held.resolve()
    held = undefined
    await f.approver.keyDeliveryIdle('acc1', 'team')
    // The member is removed before its next claim; only its credential can confirm it.
    f.relay.memberRemoved = true
    await assert.rejects(
      f.joiner.claimMemberJoin('team', submitted.requestId),
      /^Error: e2ee_member_removed$/
    )
    // The removal receipt fences this identity: reopening reports the removal.
    await assert.rejects(f.joiner.open('team'), /e2ee_member_removed/)
  }
)

void test(
  'a joiner refuses a signed history that diverges from the invitation checkpoint',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const submitted = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin(
      'team',
      submitted.requestId,
      'explicit',
      submitted.keyPackageHex
    )
    await f.approver.keyDeliveryIdle('acc1', 'team')
    const find = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
        if (entry.isFile() && entry.name === 'creations.sqlite')
          return join(entry.parentPath, entry.name)
      return null
    }
    const path = await find(f.memberDirectory)
    const rewrite = (change) => {
      const db = new DatabaseSync(path)
      try {
        const row = db.prepare('SELECT offer FROM member_joins WHERE workspace_id=?').get('team')
        const next = change(row.offer)
        db.prepare('UPDATE member_joins SET offer=? WHERE workspace_id=?').run(next, 'team')
        return row.offer
      } finally {
        db.close()
      }
    }
    // The invitation names a checkpoint hash the genuine, self-admitting history lacks.
    const original = rewrite((offer) =>
      JSON.stringify({ ...JSON.parse(offer), mode: 'link', checkpointHash: 'ab'.repeat(32) })
    )
    await assert.rejects(
      f.joiner.claimMemberJoin('team', submitted.requestId),
      /invalid-ledger|conflict/
    )
    rewrite(() => original)
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, true)
  }
)

void test(
  'a pending join saved from a v1 invitation is retired by a reissued v2 invitation',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    const first = await f.submit()
    const find = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
        if (entry.isFile() && entry.name === 'creations.sqlite')
          return join(entry.parentPath, entry.name)
      return null
    }
    const db = new DatabaseSync(await find(f.memberDirectory))
    let keyPackageHex
    try {
      const row = db
        .prepare('SELECT offer,key_package FROM member_joins WHERE workspace_id=?')
        .get('team')
      keyPackageHex = row.key_package
      const {
        signature: _signature,
        checkpointPosition: _position,
        checkpointHash: _hash,
        ...pins
      } = JSON.parse(row.offer)
      db.prepare('UPDATE member_joins SET offer=? WHERE workspace_id=?').run(
        JSON.stringify({ ...pins, version: 1, endorser: 'ee'.repeat(32) }),
        'team'
      )
    } finally {
      db.close()
    }
    // The v1 row can never be admitted: it is not offered as a pending join.
    assert.equal(await f.joiner.pendingMemberJoin('team'), null)
    const again = await f.invite()
    const second = await f.joiner.prepareMemberJoin(again)
    assert.equal(
      JSON.stringify(f.relay.retired),
      JSON.stringify([{ token: f.offer.token, keyPackageHex }])
    )
    assert.notEqual(second.requestId, first.requestId)
    assert.equal(
      JSON.stringify(await f.joiner.pendingMemberJoin('team')),
      JSON.stringify({
        offer: again,
        requestId: second.requestId,
        safetyNumber: memberSafetyNumber(second.keyPackageHex)
      })
    )
  }
)

void test(
  'a member whose retained join predates signed invitations still reopens its workspace',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const submitted = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin(
      'team',
      submitted.requestId,
      'explicit',
      submitted.keyPackageHex
    )
    await f.approver.keyDeliveryIdle('acc1', 'team')
    assert.equal((await f.joiner.claimMemberJoin('team', submitted.requestId)).ready, true)
    await f.joiner.memberSettleIdle('member', 'team')
    // The join was retained by a build that wrote invitations without an endorsement.
    const find = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
        if (entry.isFile() && entry.name === 'creations.sqlite')
          return join(entry.parentPath, entry.name)
      return null
    }
    const path = await find(f.memberDirectory)
    assert.ok(path)
    const db = new DatabaseSync(path)
    try {
      const row = db
        .prepare('SELECT offer,history FROM member_joins WHERE workspace_id=?')
        .get('team')
      const checkpoint = db
        .prepare('SELECT origin FROM member_join_checkpoints WHERE workspace_id=?')
        .get('team')
      assert.ok(row.history || checkpoint?.origin)
      const { signature, ...unsigned } = JSON.parse(row.offer)
      assert.ok(signature)
      db.prepare('UPDATE member_joins SET offer=? WHERE workspace_id=?').run(
        JSON.stringify(unsigned),
        'team'
      )
    } finally {
      db.close()
    }
    const creation = await f.memberApi.withDesktopE2eeAccount(
      (account) => account.bootstrap.creationFor('team'),
      'team',
      false
    )
    assert.equal(creation.genesisHash, f.offer.genesisHash)
  }
)

void test(
  'a removed member that has not yet observed its removal can submit a new invitation',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const first = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin('team', first.requestId, 'explicit', first.keyPackageHex)
    await f.approver.keyDeliveryIdle('acc1', 'team')
    assert.equal((await f.joiner.claimMemberJoin('team', first.requestId)).ready, true)
    await f.joiner.memberSettleIdle('member', 'team')
    // An administrator removes the member and invites it again. The member opens the new
    // invitation before any refresh or token request has told this device of the removal.
    f.relay.memberRemoved = true
    const again = await f.ownerApi.withDesktopE2eeAccount(
      (account) => account.host.memberOffer('team', 'link', 9_000_000_000_000),
      'team',
      false
    )
    assert.notEqual(JSON.stringify(again), JSON.stringify(f.offer))
    const second = await f.joiner.prepareMemberJoin(again)
    assert.notEqual(second.requestId, first.requestId)
    assert.notEqual(second.signingPublicKey, first.signingPublicKey)
    await assert.rejects(f.joiner.open('team'), /e2ee_member_removed/)
    // The new request is the retained pending join; the removed one no longer refuses it.
    assert.equal(
      JSON.stringify(await f.joiner.pendingMemberJoin('team')),
      JSON.stringify({
        offer: again,
        requestId: second.requestId,
        safetyNumber: memberSafetyNumber(second.keyPackageHex)
      })
    )
  }
)

void test(
  'a removed member whose local erase failed can accept a new invitation once the fault clears',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const first = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin('team', first.requestId, 'explicit', first.keyPackageHex)
    await f.approver.keyDeliveryIdle('acc1', 'team')
    assert.equal((await f.joiner.claimMemberJoin('team', first.requestId)).ready, true)
    await f.joiner.memberSettleIdle('member', 'team')
    f.relay.memberRemoved = true
    // The OS key store becomes unavailable just as the removal is confirmed, so the
    // receipt is recorded but the local erase that follows it fails.
    f.relay.onRemovalConfirmed = () => {
      f.relay.onRemovalConfirmed = undefined
      f.setMemberLocked(true)
    }
    const again = await f.ownerApi.withDesktopE2eeAccount(
      (account) => account.host.memberOffer('team', 'link', 9_000_000_000_000),
      'team',
      false
    )
    await assert.rejects(f.joiner.prepareMemberJoin(again))
    // Once the key store is back, accepting the same invitation finishes the erase and joins.
    f.setMemberLocked(false)
    const second = await f.joiner.prepareMemberJoin(again)
    assert.notEqual(second.requestId, first.requestId)
    assert.equal(
      JSON.stringify(await f.joiner.pendingMemberJoin('team')),
      JSON.stringify({
        offer: again,
        requestId: second.requestId,
        safetyNumber: memberSafetyNumber(second.keyPackageHex)
      })
    )
  }
)

void test(
  'a sign-in change while a removed join is cleaned up refuses the new invitation',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const first = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin('team', first.requestId, 'explicit', first.keyPackageHex)
    await f.approver.keyDeliveryIdle('acc1', 'team')
    assert.equal((await f.joiner.claimMemberJoin('team', first.requestId)).ready, true)
    await f.joiner.memberSettleIdle('member', 'team')
    f.relay.memberRemoved = true
    // The same account signs in again while the confirmed removal is being cleaned up.
    f.relay.onRemovalConfirmed = () => {
      f.memberIdentity.generation = (f.memberIdentity.generation ?? 0) + 1
    }
    const again = await f.ownerApi.withDesktopE2eeAccount(
      (account) => account.host.memberOffer('team', 'link', 9_000_000_000_000),
      'team',
      false
    )
    await assert.rejects(f.joiner.prepareMemberJoin(again), /^Error: e2ee_host_operation_failed$/)
    f.relay.onRemovalConfirmed = undefined
    // The removal still ends the old workspace, but no request was made for the new sign-in.
    await assert.rejects(f.joiner.open('team'), /e2ee_member_removed/)
    assert.equal(await f.joiner.pendingMemberJoin('team'), null)
  }
)

void test(
  'a current member refuses another invitation and keeps its workspace',
  { timeout: 30_000 },
  async (t) => {
    const f = await twoDeviceMemberJoin(t)
    await f.approver.open('team')
    const first = await f.submit()
    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin('team', first.requestId, 'explicit', first.keyPackageHex)
    await f.approver.keyDeliveryIdle('acc1', 'team')
    assert.equal((await f.joiner.claimMemberJoin('team', first.requestId)).ready, true)
    await f.joiner.memberSettleIdle('member', 'team')
    const again = await f.ownerApi.withDesktopE2eeAccount(
      (account) => account.host.memberOffer('team', 'link', 9_000_000_000_000),
      'team',
      false
    )
    await assert.rejects(f.joiner.prepareMemberJoin(again), /^Error: e2ee_conflict$/)
    assert.equal((await f.joiner.open('team')).hasCurrentKey, true)
  }
)

void test('quitting ends a request waiting on a slow sign-in token within the quit budget', async (t) => {
  // Injected clock: the 15 s quit budget and the 30 s request deadline only pass when ticked.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signIn = slowSignIn()
  const api = await slowSignInAccount(t, signIn)
  const { client } = await api.desktopE2eeCloudClient()
  // Stands in for a key round's history read; the host's close awaits that round.
  const round = Effect.runPromiseExit(client.history({ workspaceId: 'workspace' }))
  await settle(() => signIn.pending.size === 1)
  assert.equal(signIn.pending.size, 1)
  let finished = false
  const drained = drainMainProcessQuitResources(
    [
      {
        name: 'e2ee',
        close: async () => {
          await api.closeDesktopE2eeAccount({ quit: true })
          await round
        }
      }
    ],
    15_000
  ).finally(() => {
    finished = true
  })
  await settle(() => finished)
  t.mock.timers.tick(15_000)
  assert.deepEqual(await drained, [])
  // Cancelling the quit left no token request behind.
  assert.equal(signIn.pending.size, 0)
  assert.equal(Exit.isFailure(await round), true)
})

void test('a slow sign-in token still completes a request when nothing is quitting', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const signIn = slowSignIn()
  const api = await slowSignInAccount(t, signIn)
  const { client } = await api.desktopE2eeCloudClient()
  const read = Effect.runPromise(client.history({ workspaceId: 'workspace' }))
  await settle(() => signIn.pending.size === 1)
  // Slower than the quit budget, inside the request's own deadline.
  t.mock.timers.tick(20_000)
  signIn.answerAll()
  assert.equal((await read).position, 'p1:workspace:1:synthetic')
})

void test('after workspace creation (length 1, no prior cursor), ingesting inline appendRecord historyPage at index 1 skips history RTT while non-contiguous pages still fall back', async () => {
  let position = null
  let length = 1
  const historyCalls = []
  const ingestedPages = []
  const inlinePage = (idx) => ({
    workspaceId: 'team',
    genesisHash: '11'.repeat(32),
    checkpoint: { headHash: '22'.repeat(32), length: idx + 1 },
    startIndex: idx,
    recordsHex: ['aa'],
    position: `p1:team:${idx + 1}:cursor`,
    nextCursor: null
  })
  const f = await memberIpcFixture({
    realRefresh: true,
    client: {
      history: (args) =>
        Effect.sync(() => {
          historyCalls.push(args)
          return {
            workspaceId: 'team',
            genesisHash: '11'.repeat(32),
            checkpoint: { headHash: '22'.repeat(32), length: length + 1 },
            startIndex: 0,
            recordsHex: Array.from({ length: length + 1 }, (_v, i) => (i === 0 ? '00' : 'aa')),
            position: `p1:team:${length + 1}:bootstrapped`,
            nextCursor: null
          }
        })
    },
    host: {
      status: () =>
        Effect.succeed({
          hasCurrentKey: true,
          genesisHash: '11'.repeat(32),
          length,
          position
        }),
      ingestLedgerRecords: (_ws, page) =>
        Effect.sync(() => {
          ingestedPages.push(page.startIndex)
          position = page.position
          length = page.checkpoint.length
        })
    }
  })
  // Brand-new workspace (position === null, length === 1): contiguous startIndex=1 skips history().
  f.ipc.retainInlineHistory('team', inlinePage(1))
  await f.ipc.refresh('team', { keyMode: 'none' })
  assert.equal(historyCalls.length, 0)
  assert.deepEqual(ingestedPages, [1])
  assert.equal(length, 2)
  assert.equal(position, 'p1:team:2:cursor')

  // Bootstrapped workspace (position !== null): inline suffix serves refresh without calling history.
  f.ipc.retainInlineHistory('team', inlinePage(2))
  await f.ipc.refresh('team', { keyMode: 'none' })
  assert.equal(historyCalls.length, 0)
  assert.deepEqual(ingestedPages, [1, 2])

  // Non-contiguous inline page (startIndex=2 at length=1) or length > 1 without cursor still falls back to history().
  position = null
  length = 1
  f.ipc.retainInlineHistory('team', inlinePage(2))
  await f.ipc.refresh('team', { keyMode: 'none' })
  assert.equal(historyCalls.length, 1)
  assert.deepEqual(ingestedPages, [1, 2, 0])

  position = null
  length = 2
  f.ipc.retainInlineHistory('team', inlinePage(2))
  await f.ipc.refresh('team', { keyMode: 'none' })
  assert.equal(historyCalls.length, 2)
  assert.deepEqual(ingestedPages, [1, 2, 0, 0])
})

void test('an approval admits only the package that was reviewed', async () => {
  let prepared = 0
  const f = await memberIpcFixture({
    client: {
      memberRead: () =>
        Effect.succeed({
          workspaceId: 'team',
          requestId: approvalRequest,
          state: 'pending',
          keyPackageHex: 'abcd'
        })
    },
    host: {
      prepareWriterPrefix: () => Effect.succeed(null),
      prepareMemberAdmission: () =>
        Effect.sync(() => {
          prepared++
          return { workspaceId: 'team', requestId: approvalRequest, recordHex: 'bb' }
        })
    }
  })
  for (const reviewed of ['abce', undefined])
    await assert.rejects(
      f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', reviewed),
      /^Error: e2ee_conflict$/
    )
  assert.equal(prepared, 0)
})

void test('approveMemberJoin surfaces allowlisted errors and masks unallowlisted ones when join is uncommitted', async () => {
  let appendFailure = new BackendError({ service: 'E2eeCloud', reason: 'conflict' })
  const f = await memberIpcFixture({
    client: {
      memberRead: () =>
        Effect.succeed({
          workspaceId: 'team',
          requestId: approvalRequest,
          state: 'pending',
          keyPackageHex: 'abcd'
        }),
      memberPending: () => Effect.succeed({ invitations: [], items: [], hasMore: false }),
      appendRecord: () => Effect.fail(appendFailure)
    },
    host: {
      prepareWriterPrefix: () => Effect.succeed(null),
      prepareMemberAdmission: () =>
        Effect.succeed({ workspaceId: 'team', requestId: approvalRequest, recordHex: 'bb' })
    }
  })
  await assert.rejects(
    f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd'),
    /^Error: e2ee_conflict$/
  )
  appendFailure = new Error('e2ee_internal_secret_detail')
  await assert.rejects(
    f.ipc.approveMemberJoin('team', approvalRequest, 'explicit', 'abcd'),
    /^Error: e2ee_member_approval_failed$/
  )
})

void test('WorkspaceReaderRegistry + senderEpoch prevents stale reload cleanup from dropping a reloaded page', async () => {
  const { api } = await account()
  const sender = Object.assign(new EventEmitter(), {
    id: 43,
    isDestroyed: () => false,
    send: () => {}
  })
  const readers = new api.WorkspaceReaderRegistry()
  const queuedReleases = []
  const owner = {
    accountId: 'A',
    readers,
    bootstrap: { removedReason: () => Effect.succeed(null) },
    host: {
      pendingClose: () => Effect.succeed(undefined),
      open: () => Effect.succeed({ workspaceId: 'team', genesisHash: '11'.repeat(32) }),
      status: () => Effect.succeed('ready'),
      beginCloseWorkspace: () => Effect.succeed(Effect.void)
    }
  }
  const { E2eeIpc } = await load(
    '../ipc/services/e2ee-ipc.ts',
    e2eeIpcDependencies(
      {
        withDesktopE2eeAccount: (work) => Effect.runPromise(work(owner)),
        releaseDesktopE2eeReader: (senderId, maxEpoch) => {
          queuedReleases.push(() => readers.releaseSender(senderId, maxEpoch))
        }
      },
      sender
    )
  )
  const ipc = new E2eeIpc()
  await ipc.open('team')
  sender.emit('did-start-navigation', {}, 'synthetic-reload', false, true)
  await ipc.open('team')
  for (const runRelease of queuedReleases) runRelease()
  assert.equal(readers.count('team', 43), 1)
  assert.equal(await ipc.status('team'), 'ready')
})

void test('navigation during in-flight host.open drains the newly opened entry outside the lock without leaving an orphan', async () => {
  const sender = Object.assign(new EventEmitter(), {
    id: 44,
    isDestroyed: () => false,
    send: () => {}
  })
  let inLock = false
  let beginInLock = false
  let drainInLock = null
  const events = []
  const openEntered = Promise.withResolvers()
  const releaseOpen = Promise.withResolvers()
  const owner = {
    accountId: 'A',
    readers: new Map(),
    bootstrap: { removedReason: () => Effect.succeed(null) },
    host: {
      pendingClose: () => Effect.succeed(undefined),
      open: () =>
        Effect.promise(async () => {
          openEntered.resolve()
          await releaseOpen.promise
          return { workspaceId: 'team', genesisHash: '11'.repeat(32) }
        }),
      beginCloseWorkspace: () =>
        Effect.sync(() => {
          beginInLock = inLock
          events.push('begin')
          return Effect.sync(() => {
            drainInLock = inLock
            events.push('drain')
          })
        })
    }
  }
  const { E2eeIpc } = await load(
    '../ipc/services/e2ee-ipc.ts',
    e2eeIpcDependencies(
      {
        withDesktopE2eeAccount: async (work) => {
          inLock = true
          try {
            return await Effect.runPromise(work(owner))
          } finally {
            inLock = false
          }
        },
        releaseDesktopE2eeReader: () => {}
      },
      sender
    )
  )
  const ipc = new E2eeIpc()
  const opening = ipc.open('team')
  await openEntered.promise
  sender.emit('did-start-navigation', {}, 'synthetic-reload', false, true)
  releaseOpen.resolve()
  await assert.rejects(opening, /^Error: e2ee_closed$/)
  assert.equal(owner.readers.size, 0)
  assert.equal(beginInLock, true)
  assert.equal(drainInLock, false)
  assert.deepEqual(events, ['begin', 'drain'])
})

void test('keyDelivery.wake aborts pre-sleep hung round, retries in-fiber, and ignores standalone wake without sleep', async () => {
  const { makeDesktopKeyDelivery } = await import('./e2ee-key-delivery.mts')
  let now = 1_000
  const clock = fakeKeyDeliveryTimers()
  let attempts = 0
  let roundInFlight = false
  let overlappedRound = false
  const firstHung = Promise.withResolvers()
  const secondStarted = Promise.withResolvers()
  const releaseSecond = Promise.withResolvers()
  const windowReaders = new Map([['team', new Map([[99, 1]])]])
  const networkAbort = new AbortController()
  const delivery = makeDesktopKeyDelivery({
    identity: () => ({ userId: 'A', generation: 1 }),
    now: () => now,
    timers: () => clock.timers,
    remember: () => {},
    code: () => 'e2ee_network',
    scope: () => (work) =>
      Effect.runPromise(
        work({
          accountId: 'A',
          readers: windowReaders,
          bootstrap: { deviceCredential: () => Effect.succeed('cred') },
          host: {
            open: () => Effect.void,
            beginCloseWorkspace: () => Effect.succeed(Effect.void),
            status: () => Effect.succeed({ hasCurrentKey: true, position: 'p1' }),
            keyDeliveryTarget: () => Effect.succeed(true),
            distributeKeys: (_ws, mailbox) =>
              Effect.tryPromise({
                try: async () => {
                  if (roundInFlight) overlappedRound = true
                  roundInFlight = true
                  try {
                    const attempt = ++attempts
                    const box = mailbox(networkAbort.signal)
                    if (attempt === 1) {
                      firstHung.resolve()
                      await box.waitForAbort()
                      throw new Error('AbortError')
                    }
                    secondStarted.resolve()
                    await Promise.race([
                      releaseSecond.promise,
                      box.waitForAbort().then(() => {
                        throw new Error('healthy pass must not be aborted')
                      })
                    ])
                  } finally {
                    roundInFlight = false
                  }
                },
                catch: (error) => error
              }),
            keyDeliveryEvidence: () => Effect.succeed('delivered')
          }
        })
      ),
    cloud: async () => ({
      accountId: 'A',
      client: {
        mailbox: (_access, signal) => ({
          waitForAbort: () =>
            new Promise((resolve) => {
              if (signal.aborted) resolve()
              else signal.addEventListener('abort', () => resolve(), { once: true })
            })
        }),
        staging: () => ({}),
        history: () => Effect.succeed({ recordsHex: [], nextCursor: null })
      }
    }),
    run: (_accountId, effect) => Effect.runPromise(effect)
  })
  delivery.track('A', 'team', approvalRequest, approvalDevice)
  await firstHung.promise
  // Standalone wake without prior sleep never aborts a healthy in-flight round.
  delivery.wake(undefined)
  assert.equal(attempts, 1)
  // Sleep at t=1_500 then wake aborts pre-sleep pass #1 and retries pass #2 directly in-fiber.
  const sleptAt = (now = 1_500)
  now = 31_500
  delivery.wake(sleptAt)
  await secondStarted.promise
  // A second wake with the old sleptAt does not abort pass #2 (started at 31_500 > 1_500).
  delivery.wake(sleptAt)
  releaseSecond.resolve()
  await delivery.idle('A', 'team')
  assert.equal(overlappedRound, false)
  assert.equal(attempts, 2)
  assert.equal(delivery.slots.get('A\nteam')?.requests.get(approvalRequest)?.state, 'delivered')
})

void test('makeDesktopIrohClient.reset closes stale pre-sleep endpoint so next prepare opens a fresh one', async () => {
  const { makeDesktopIrohClient } = await import('./e2ee-iroh.mts')
  let opened = 0
  let closed = 0
  const machineKey = 'ab'.repeat(32)
  const fakeNative = {
    openEndpoint: async () => {
      const id = ++opened
      return {
        id,
        online: async () => true,
        hasConnection: async () => false,
        warm: async () => {},
        call: async () => ({ nextReply: async () => null, cancel: () => {} }),
        close: async () => {
          closed += 1
        }
      }
    }
  }
  const fakeLedger = {
    inspectState: () => ({
      devices: new Map([
        [
          'cd'.repeat(32),
          {
            kind: 'machine',
            machineId: 'm1',
            keyBundle: { transportPublicKey: Buffer.from(machineKey, 'hex') }
          }
        ]
      ])
    })
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* makeDesktopIrohClient({
          native: fakeNative,
          relays: { urls: ['https://relay.example.invalid'] },
          withSeed: (open) => Effect.promise(() => open(new Uint8Array(32))),
          ledger: () => Effect.succeed(fakeLedger)
        })
        yield* client.prepare('m1')
        assert.equal(opened, 1)
        assert.ok(yield* client.peek('m1'))
        yield* client.reset()
        assert.equal(yield* client.peek('m1'), undefined)
        yield* client.prepare('m1')
        assert.equal(opened, 2)
      })
    )
  )
  assert.equal(closed, 2)
})

void test('account pairing retries activation after a transient mailbox outage even once registered as personal', async (t) => {
  const { f, cloud, requester, approving } = await accountPairingFixture(t)
  const originalKeyServices = cloud.keyServices
  let failMailbox = true
  let fetchAttempts = 0
  cloud.keyServices = (access) =>
    Effect.map(originalKeyServices(access), (services) => ({
      ...services,
      mailbox: () => {
        const inner = services.mailbox()
        return {
          ...inner,
          fetch: (...args) => {
            fetchAttempts++
            if (failMailbox) return Effect.fail(new Error('transient mailbox outage'))
            return inner.fetch(...args)
          }
        }
      }
    }))
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  const firstPoll = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(firstPoll.status, 'waiting')
  assert.ok(fetchAttempts >= 1)

  failMailbox = false
  const secondPoll = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(secondPoll.status, 'joined')
  assert.ok(fetchAttempts >= 2)
})

void test('account pairing finishes to joined even when normal key sync delivers hasCurrentKey between polls', async (t) => {
  const { f, newDevice, cloud, requester, approving } = await accountPairingFixture(t)
  const originalKeyServices = cloud.keyServices
  let failMailbox = true
  cloud.keyServices = (access) =>
    Effect.map(originalKeyServices(access), (services) => ({
      ...services,
      mailbox: () => {
        const inner = services.mailbox()
        return {
          ...inner,
          fetch: (...args) =>
            failMailbox ? Effect.fail(new Error('transient mailbox outage')) : inner.fetch(...args)
        }
      }
    }))
  const request = await Effect.runPromise(requester.requestAccountPairing({}))
  const preview = await Effect.runPromise(approving.inspectAccountPairing(request.pairingString))
  await Effect.runPromise(
    approving.approveAccountPairing({
      pairingString: request.pairingString,
      requestId: preview.requestId,
      workspaceIds: [f.workspaceId]
    })
  )
  const firstPoll = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(firstPoll.status, 'waiting')

  failMailbox = false
  const origStatus = newDevice.host.status.bind(newDevice.host)
  newDevice.host.status = (workspaceId) =>
    Effect.map(origStatus(workspaceId), (s) => ({ ...s, hasCurrentKey: true }))
  const secondPoll = await Effect.runPromise(requester.accountPairingRequest())
  assert.equal(secondPoll.status, 'joined')
})

void test('SQLite pairing store retries through brief cross-connection write lock', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { makeSqliteAccountPairingStore } = await import('./e2ee-account-pairing.mts')
  const dir = mkdtempSync(join(tmpdir(), 'lody-e2ee-busy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'account-pairing.sqlite')
  const db1 = new DatabaseSync(dbPath)
  const store1 = makeSqliteAccountPairingStore(db1)
  const lockDb = new DatabaseSync(dbPath)
  t.after(() => {
    try {
      lockDb.close()
    } catch {}
    try {
      db1.close()
    } catch {}
  })

  const lookupId = 'ab'.repeat(16)
  lockDb.exec('BEGIN IMMEDIATE')
  const releaseTimer = setTimeout(() => {
    lockDb.exec('COMMIT')
  }, 60)
  t.after(() => clearTimeout(releaseTimer))

  await Effect.runPromise(store1.addJoined(lookupId, 'ws-a'))

  const db2 = new DatabaseSync(dbPath)
  t.after(() => db2.close())
  const store2 = makeSqliteAccountPairingStore(db2)
  const requestEntries = await Effect.runPromise(store2.joined(lookupId))
  assert.equal(requestEntries.has('ws-a'), true)
})

void test('makeDesktopKeyDelivery persists failed tasks across restarts and clears them once delivered or dropped', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { makeDesktopKeyDelivery, makeSqliteDesktopKeyDeliveryStore } =
    await import('./e2ee-key-delivery.mts')
  const dir = mkdtempSync(join(tmpdir(), 'lody-e2ee-delivery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'key-delivery.sqlite')
  const requestId = 'aa'.repeat(16)
  const device = 'bb'.repeat(32)
  let now = 1_000
  let failRound = true
  const createDelivery = (generation) => {
    const clock = fakeKeyDeliveryTimers()
    return makeDesktopKeyDelivery({
      identity: () => ({ userId: 'A', generation }),
      now: () => now,
      timers: () => clock.timers,
      remember: () => {},
      code: () => 'e2ee_network',
      scope: () => (work) =>
        Effect.runPromise(
          work({
            accountId: 'A',
            readers: new Map(),
            bootstrap: { deviceCredential: () => Effect.succeed('cred') },
            host: {
              open: () => Effect.void,
              beginCloseWorkspace: () => Effect.succeed(Effect.void),
              status: () => Effect.succeed({ hasCurrentKey: true, position: 'p1' }),
              keyDeliveryTarget: () => Effect.succeed(true),
              distributeKeys: () =>
                failRound ? Effect.fail(new Error('e2ee_network')) : Effect.void,
              keyDeliveryEvidence: () => Effect.succeed('delivered')
            }
          })
        ),
      cloud: async () => ({
        accountId: 'A',
        client: {
          mailbox: () => ({}),
          staging: () => ({}),
          history: () => Effect.succeed({ recordsHex: [], nextCursor: null })
        }
      }),
      run: (_account, effect) => Effect.runPromise(effect),
      store: makeSqliteDesktopKeyDeliveryStore(() => dbPath)
    })
  }

  const first = createDelivery(1)
  first.track('A', 'team', requestId, device)
  await first.idle('A', 'team')
  assert.deepEqual(first.list('A', 'team'), [{ requestId, state: 'failed', code: 'e2ee_network' }])

  // Simulate Desktop restart with a fresh in-memory key delivery owner and a new login generation.
  const reopened = createDelivery(2)
  assert.deepEqual(reopened.list('A', 'team'), [
    { requestId, state: 'failed', code: 'e2ee_network' }
  ])

  // Manual retry succeeds and removes the task from persistent storage.
  failRound = false
  const retried = reopened.retryNow('A', 'team', requestId)
  assert.equal(retried?.requestId, requestId)
  await reopened.idle('A', 'team')
  assert.deepEqual(reopened.list('A', 'team'), [{ requestId, state: 'delivered' }])

  const afterDelivery = createDelivery(3)
  assert.deepEqual(afterDelivery.list('A', 'team'), [])
  afterDelivery.dropWorkspace('team', 'A')
})

void test('makeDesktopKeyDelivery does not write terminated or dropped in-flight tasks back to SQLite', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { makeDesktopKeyDelivery, makeSqliteDesktopKeyDeliveryStore } =
    await import('./e2ee-key-delivery.mts')
  const dir = mkdtempSync(join(tmpdir(), 'lody-e2ee-delivery-term-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'key-delivery.sqlite')
  const requestId = 'cc'.repeat(16)
  const device = 'dd'.repeat(32)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const makeDelivery = (generation, mode) => {
    const clock = fakeKeyDeliveryTimers()
    return makeDesktopKeyDelivery({
      identity: () => ({ userId: 'A', generation }),
      now: () => 1_000,
      timers: () => clock.timers,
      remember: () => {},
      code: (err) => (err instanceof Error ? err.message : 'e2ee_network'),
      scope: () => (work) =>
        Effect.runPromise(
          work({
            accountId: 'A',
            readers: new Map(),
            bootstrap: { deviceCredential: () => Effect.succeed('cred') },
            host: {
              open: () => Effect.void,
              beginCloseWorkspace: () => Effect.succeed(Effect.void),
              status: () => Effect.succeed({ hasCurrentKey: true, position: 'p1' }),
              keyDeliveryTarget: () => Effect.succeed(true),
              distributeKeys: () =>
                mode === 'terminal'
                  ? Effect.fail(new Error('e2ee_member_removed'))
                  : Effect.tryPromise({
                      try: async () => {
                        entered.resolve()
                        await release.promise
                        throw new Error('AbortError')
                      },
                      catch: (err) => err
                    }),
              keyDeliveryEvidence: () => Effect.succeed('delivered')
            }
          })
        ),
      cloud: async () => ({
        accountId: 'A',
        client: {
          mailbox: () => ({}),
          staging: () => ({}),
          history: () => Effect.succeed({ recordsHex: [], nextCursor: null })
        }
      }),
      run: (_account, effect) => Effect.runPromise(effect),
      store: makeSqliteDesktopKeyDeliveryStore(() => dbPath)
    })
  }

  // Case 1: permanent terminal failure mid-round must not resurrect as interrupted.
  const first = makeDelivery(1, 'terminal')
  first.track('A', 'team', requestId, device)
  await first.idle('A', 'team')
  assert.deepEqual(makeDelivery(2, 'terminal').list('A', 'team'), [])

  // Case 2: workspace drop mid-round must not resurrect as interrupted.
  const second = makeDelivery(3, 'drop')
  second.track('A', 'team', requestId, device)
  await entered.promise
  const wait = second.idle('A', 'team')
  second.dropWorkspace('team', 'A')
  release.resolve()
  await wait
  assert.deepEqual(makeDelivery(4, 'drop').list('A', 'team'), [])
})

void test('makeSqliteDesktopKeyDeliveryStore scopes workspace removal to accountId and preserves other accounts on reset', async (t) => {
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { makeSqliteDesktopKeyDeliveryStore } = await import('./e2ee-key-delivery.mts')
  const dir = mkdtempSync(join(tmpdir(), 'lody-e2ee-delivery-acct-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sharedDb = join(dir, 'shared-key-delivery.sqlite')
  const store = makeSqliteDesktopKeyDeliveryStore(() => sharedDb)
  const reqA = '11'.repeat(16)
  const reqB = '22'.repeat(16)
  store.upsert('A', 'team', {
    requestId: reqA,
    device: 'aa'.repeat(32),
    state: 'failed',
    code: 'e2ee_network',
    attempts: 1,
    retryAt: 5_000
  })
  store.upsert('B', 'team', {
    requestId: reqB,
    device: 'bb'.repeat(32),
    state: 'pending',
    attempts: 0,
    retryAt: 0
  })

  // Resetting Account B on a fresh store instance (cold start) deletes only B's row.
  const coldStore = makeSqliteDesktopKeyDeliveryStore(() => sharedDb)
  coldStore.removeWorkspace('team', 'B')
  assert.deepEqual(coldStore.list('B', 'team'), [])
  assert.deepEqual(
    coldStore.list('A', 'team').map((r) => r.requestId),
    [reqA]
  )

  // Cold-start delete on a nonexistent per-account DB does not create an empty file.
  const missingDb = join(dir, 'missing.sqlite')
  makeSqliteDesktopKeyDeliveryStore(() => missingDb).removeWorkspace('team', 'C')
  assert.equal(existsSync(missingDb), false)
})

void test('makeDesktopKeyDelivery blocks same-process re-hydration after e2ee_restart-required and resumes on fresh instance', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { makeDesktopKeyDelivery, makeSqliteDesktopKeyDeliveryStore } =
    await import('./e2ee-key-delivery.mts')
  const dir = mkdtempSync(join(tmpdir(), 'lody-e2ee-delivery-restart-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'key-delivery.sqlite')
  const requestId = 'ee'.repeat(16)
  const device = 'ff'.repeat(32)
  let rounds = 0
  let failRestartRequired = true
  const createDelivery = (generation) => {
    const clock = fakeKeyDeliveryTimers()
    const store = makeSqliteDesktopKeyDeliveryStore(() => dbPath)
    t.after(() => store.close())
    return makeDesktopKeyDelivery({
      identity: () => ({ userId: 'A', generation }),
      now: () => 1_000,
      timers: () => clock.timers,
      remember: () => {},
      code: (err) => (err instanceof Error ? err.message : 'e2ee_network'),
      scope: () => (work) =>
        Effect.runPromise(
          work({
            accountId: 'A',
            readers: new Map(),
            bootstrap: { deviceCredential: () => Effect.succeed('cred') },
            host: {
              open: () => Effect.void,
              beginCloseWorkspace: () => Effect.succeed(Effect.void),
              status: () => Effect.succeed({ hasCurrentKey: true, position: 'p1' }),
              keyDeliveryTarget: () => Effect.succeed(true),
              distributeKeys: () => {
                rounds += 1
                return failRestartRequired
                  ? Effect.fail(new Error('e2ee_restart-required'))
                  : Effect.void
              },
              keyDeliveryEvidence: () => Effect.succeed('delivered')
            }
          })
        ),
      cloud: async () => ({
        accountId: 'A',
        client: {
          mailbox: () => ({}),
          staging: () => ({}),
          history: () => Effect.succeed({ recordsHex: [], nextCursor: null })
        }
      }),
      run: (_account, effect) => Effect.runPromise(effect),
      store
    })
  }

  const first = createDelivery(1)
  first.track('A', 'team', requestId, device)
  await first.idle('A', 'team')
  assert.equal(rounds, 1)

  // Subsequent polls on the same process instance must not re-hydrate or loop.
  assert.deepEqual(first.list('A', 'team'), [])
  first.retryDue('A', 'team')
  await first.idle('A', 'team')
  assert.equal(first.retryNow('A', 'team', requestId), null)
  assert.equal(rounds, 1)

  // A fresh instance backed by the same SQLite row resumes delivery after restart.
  failRestartRequired = false
  const restarted = createDelivery(2)
  const hydrated = restarted.list('A', 'team')
  assert.equal(hydrated.length, 1)
  assert.equal(hydrated[0].requestId, requestId)
  await restarted.idle('A', 'team')
  assert.equal(rounds, 2)
  assert.deepEqual(restarted.list('A', 'team'), [{ requestId, state: 'delivered' }])

  // dropWorkspace clears the per-process block so a later persisted row can hydrate again.
  first.dropWorkspace('team', 'A')
  assert.deepEqual(first.list('A', 'team'), [])
})

void test('makeSqliteDesktopKeyDeliveryStore.close closes handles and track eviction removes undelivered rows', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { makeDesktopKeyDelivery, makeSqliteDesktopKeyDeliveryStore } =
    await import('./e2ee-key-delivery.mts')
  const dir = mkdtempSync(join(tmpdir(), 'lody-e2ee-delivery-evict-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'key-delivery.sqlite')
  const store = makeSqliteDesktopKeyDeliveryStore(() => dbPath)
  const evictedId = '00'.padStart(32, '0')
  store.upsert('A', 'team', {
    requestId: evictedId,
    device: 'aa'.repeat(32),
    state: 'pending',
    attempts: 0,
    retryAt: 0
  })
  // close() is idempotent and releases the open handle while preserving persisted rows.
  store.close()
  store.close()
  assert.deepEqual(
    store.list('A', 'team').map((r) => r.requestId),
    [evictedId]
  )

  const clock = fakeKeyDeliveryTimers()
  const delivery = makeDesktopKeyDelivery({
    identity: () => ({ userId: 'A', generation: 1 }),
    now: () => 1_000,
    timers: () => clock.timers,
    remember: () => {},
    code: () => 'e2ee_network',
    scope: () => (work) =>
      Effect.runPromise(
        work({
          accountId: 'A',
          readers: new Map(),
          bootstrap: { deviceCredential: () => Effect.succeed('cred') },
          host: {
            open: () => Effect.void,
            beginCloseWorkspace: () => Effect.succeed(Effect.void),
            status: () => Effect.succeed({ hasCurrentKey: true, position: 'p1' }),
            keyDeliveryTarget: () => Effect.succeed(true),
            distributeKeys: () => Effect.fail(new Error('e2ee_network')),
            keyDeliveryEvidence: () => Effect.succeed('delivered')
          }
        })
      ),
    cloud: async () => ({
      accountId: 'A',
      client: {
        mailbox: () => ({}),
        staging: () => ({}),
        history: () => Effect.succeed({ recordsHex: [], nextCursor: null })
      }
    }),
    run: (_account, effect) => Effect.runPromise(effect),
    store
  })
  for (let index = 1; index <= 32; index += 1) {
    delivery.track('A', 'team', index.toString(16).padStart(32, '0'), 'bb'.repeat(32))
  }
  await delivery.idle('A', 'team')
  const persisted = store.list('A', 'team').map((r) => r.requestId)
  assert.equal(persisted.length, 32)
  assert.equal(persisted.includes(evictedId), false)
  store.close()
})

void test(
  'a failed initial memberSubmit marks pendingMemberJoin unsubmitted and retries idempotently',
  { timeout: 30_000 },
  async (t) => {
    let failSubmit = true
    const f = await twoDeviceMemberJoin(t, {
      latency: (name) =>
        failSubmit && name === 'memberSubmit' ? Effect.fail(new Error('e2ee_network')) : Effect.void
    })
    await f.approver.open('team')
    const linkSecret = Buffer.alloc(16, 0xaa).toString('base64url')
    await assert.rejects(f.joiner.prepareMemberJoin(f.offer, { linkSecret }), /e2ee_network/)
    const unsubmitted = await f.joiner.pendingMemberJoin('team')
    assert.ok(unsubmitted?.requestId)
    assert.equal(unsubmitted.submitted, false)
    // What the applicant reads out exists before the relay ever answered.
    assert.match(unsubmitted.safetyNumber, /^\d{5}( \d{5}){5}$/)

    // Network recovers and the link is reopened without #s= (linkSecret omitted):
    // retrying prepareMemberJoin must reuse the persisted requestMac and exact saved request.
    failSubmit = false
    const submitted = await f.submit()
    assert.equal(submitted.requestId, unsubmitted.requestId)
    assert.equal(memberSafetyNumber(submitted.keyPackageHex), unsubmitted.safetyNumber)
    assert.match(submitted.requestMac ?? '', /^[0-9a-f]{64}$/)
    const afterSubmit = await f.joiner.pendingMemberJoin('team')
    assert.equal(afterSubmit?.requestId, unsubmitted.requestId)
    assert.equal(afterSubmit?.submitted, undefined)

    await f.approver.memberJoinRequests('team')
    await f.approver.approveMemberJoin(
      'team',
      submitted.requestId,
      'explicit',
      submitted.keyPackageHex
    )
    await f.approver.keyDeliveryIdle('acc1', 'team')
    let claimed = await f.joiner.claimMemberJoin('team', submitted.requestId)
    for (let attempt = 0; !claimed.ready && attempt < 3; attempt++)
      claimed = await f.joiner.claimMemberJoin('team', submitted.requestId)
    assert.equal(claimed.ready, true)
  }
)

for (const [source, receipt] of [
  ['history', false],
  ['checkpoint', false],
  ['history', true],
  ['checkpoint', true]
]) {
  const scenario = receipt ? 'interrupted cleanup' : 'ledger only'
  void test(`a revoked desktop pairs again only after fresh approval (${source}, ${scenario})`, async (t) => {
    const { f, approver, newDevice, genesisHash, requester, approving, cloud, hostFor, appended } =
      await accountPairingFixture(t)
    const { workspaceId } = f
    const run = Effect.runPromise
    const genesis = Result.getOrThrow(Bytes.genesisHash(Buffer.from(genesisHash, 'hex')))
    const ledger = async () => {
      const { recordsHex } = await run(approver.host.ledgerView(workspaceId))
      const records = recordsHex.map((value) => Buffer.from(value, 'hex'))
      return Result.getOrThrow(
        verifyLedger({
          anchor: genesis,
          records,
          checkpoint: { head: hashRecordBytes(records.at(-1)), length: records.length }
        })
      )
    }
    const approve = async ({ pairingString }) => {
      const { requestId } = await run(approving.inspectAccountPairing(pairingString))
      const result = await run(
        approving.approveAccountPairing({ pairingString, requestId, workspaceIds: [workspaceId] })
      )
      assert.deepEqual(result.workspaces, [{ workspaceId, outcome: 'admitted' }])
    }
    await approve(await run(requester.requestAccountPairing({ workspaceId })))
    assert.equal((await run(requester.accountPairingRequest())).status, 'joined')
    const original = await run(newDevice.host.open(workspaceId))
    const credential = await run(newDevice.bootstrap.deviceCredential(workspaceId))
    const scope = Effect.runSync(Scope.make())
    t.after(() => run(Scope.close(scope, Exit.void)))
    let view = await ledger()
    const mailbox = await run(
      makeSqliteKeyMailbox({
        path: join(approver.path, 'rejoin-mailbox.sqlite'),
        mode: 'create',
        genesis,
        ledger: () => Effect.succeed(view)
      }).pipe(Scope.provide(scope))
    )
    const port = async (id) =>
      Context.get(
        await run(
          Layer.buildWithScope(
            referenceKeyMailbox(mailbox, Result.getOrThrow(Bytes.deviceId(Buffer.from(id, 'hex')))),
            scope
          )
        ),
        KeyMailbox
      )
    const sender = await port((await run(approver.host.status(workspaceId))).deviceId)
    const recipient = await port(original.deviceId)
    await run(approver.host.keyRound(workspaceId, () => sender))
    await run(newDevice.host.keyRound(workspaceId, () => recipient))
    const content = {
      room: { kind: 'meta' },
      context: {
        protocol: 'loro-streams-crdt-payload-protection',
        version: 2,
        kind: 'update_batch'
      },
      additionalData: new Uint8Array([1])
    }
    const seal = (host, epoch) =>
      run(host.seal(workspaceId, { ...content, epoch, plaintext: new Uint8Array([1, 2, epoch]) }))
    const read = (host, frame) => run(host.openContent(workspaceId, { ...content, ...frame }))
    const oldFrame = await seal(approver.host, 0)
    assert.deepEqual(await read(newDevice.host, oldFrame), new Uint8Array([1, 2, 0]))
    const records = (await run(approver.host.ledgerView(workspaceId))).recordsHex.map((hex) =>
      Buffer.from(hex, 'hex')
    )
    const groups = new Map()
    const ports = () => ({
      history: () =>
        Effect.succeed({
          workspaceId,
          genesisHash,
          startIndex: 0,
          recordsHex: records.map((record) => Buffer.from(record).toString('hex')),
          checkpoint: {
            headHash: Buffer.from(view.head.toBytes()).toString('hex'),
            length: view.length
          },
          position: `p1:${workspaceId}:${view.length}:source-${view.length}:0`,
          nextCursor: null
        }),
      mailbox: () => sender,
      log: {
        read: () =>
          Effect.succeed({
            records: [...records],
            checkpoint: { head: view.head, length: view.length }
          }),
        appendCas: (_anchor, expected, record) =>
          Effect.sync(() => {
            assert.ok(view.head.equals(expected.head))
            records.push(record)
            view = Result.getOrThrow(
              verifyLedger({
                anchor: genesis,
                records,
                checkpoint: { head: hashRecordBytes(record), length: records.length }
              })
            )
          })
      },
      staging: () => ({
        stageGroup: (group) => Effect.sync(() => void groups.set(group.recordHash, group)),
        readGroup: (key) => Effect.succeed(groups.get(key.recordHash) ?? null),
        deleteGroup: () => Effect.void
      })
    })
    assert.equal(
      await run(
        approver.host.manage(
          workspaceId,
          { type: 'revokeAndRotate', target: original.signingPublicKey },
          ports
        )
      ),
      'Committed'
    )
    await f.append(newDevice, genesisHash, Buffer.from(records.at(-1)).toString('hex'))
    const newFrame = await seal(approver.host, 1)
    await assert.rejects(read(newDevice.host, newFrame))
    await newDevice.create('other-workspace')
    const other = await run(newDevice.host.status('other-workspace'))
    if (receipt) {
      // Stop after the authenticated receipt is durable, before custody is erased.
      assert.equal(
        await run(
          newDevice.bootstrap.recordRemovedWorkspace({
            workspaceId,
            genesisHash,
            signingPublicKey: original.signingPublicKey,
            credential,
            reason: 'device_revoked'
          })
        ),
        true
      )
    }
    await newDevice.close()
    if (source === 'checkpoint') {
      cloud.joinSource = () => ({
        readRecords: (index, limit) =>
          Effect.promise(async () => {
            const page = await run(cloud.history({ workspaceId }))
            const records = page.recordsHex
              .slice(index, index + limit)
              .map((hex) => new Uint8Array(Buffer.from(hex, 'hex')))
            return {
              records,
              tip: {
                length: page.checkpoint.length,
                head: Result.getOrThrow(
                  Bytes.recordHash(Buffer.from(page.checkpoint.headHash, 'hex'))
                )
              },
              nextOffset: page.position
            }
          }),
        readSnapshot: () => Effect.fail(new Error('no snapshot'))
      })
    }
    const peer = await f.open('new-device')
    if (receipt) {
      await peer.attach('other-workspace')
      await assert.rejects(run(peer.host.open(workspaceId)), { code: 'device_revoked' })
    }
    const retry = hostFor(peer, 'account-pairing.sqlite')
    const history = cloud.history
    cloud.history = (request) =>
      request.credential === credential
        ? Effect.fail(new E2eeDeviceRevokedError())
        : history(request)
    const saved = f.db(peer, 'creations.sqlite', (db) =>
      db.prepare('SELECT pin,request_hex FROM personal_joins WHERE workspace_id=?').get(workspaceId)
    )
    const pin = {
      workspaceId,
      genesisHash,
      genesisRecordHex: records[0].toString('hex'),
      membershipId: original.membershipId,
      verifiedView: view
    }
    await assert.rejects(
      run(peer.bootstrap.accountPairingIdentity({ ...pin, membershipId: '00'.repeat(16) }))
    )
    await assert.rejects(
      run(peer.bootstrap.accountPairingIdentity({ ...pin, genesisHash: '00'.repeat(32) }))
    )
    assert.equal(
      f.db(peer, 'creations.sqlite', (db) =>
        db.prepare('SELECT device_id FROM account_successors').get()
      ),
      undefined
    )
    const cancelled = await run(retry.requestAccountPairing({ workspaceId }))
    const pending = await run(approving.inspectAccountPairing(cancelled.pairingString))
    assert.notEqual(pending.workspaces[0].deviceId, original.deviceId)
    await run(retry.cancelAccountPairing())
    const claim = cloud.pairingClaim
    const rejected = await run(retry.requestAccountPairing({ workspaceId }))
    const preview = await run(approving.inspectAccountPairing(rejected.pairingString))
    await run(
      approving.declineAccountPairing({
        requestId: preview.requestId,
        pairingString: rejected.pairingString
      })
    )
    cloud.pairingClaim = () => Effect.succeed({ status: 'declined', approvals: [] })
    assert.equal((await run(retry.accountPairingRequest())).status, 'declined')
    cloud.pairingClaim = claim
    const request = await run(retry.requestAccountPairing(receipt ? {} : { workspaceId }))
    assert.notEqual(request.pairingString, cancelled.pairingString)
    assert.equal(await run(peer.bootstrap.deviceCredential(workspaceId)), credential)
    assert.equal((await run(retry.accountPairingRequest())).status, 'waiting')
    await approve(request)
    view = await ledger()
    await run(approver.host.keyRound(workspaceId, () => sender))
    const nextId = Buffer.from(
      deviceIdOf(
        Result.getOrThrow(decodeRecord(Buffer.from(appended.at(-1).recordHex, 'hex'))).body
          .operation.keyBundle
      )
    ).toString('hex')
    const receiving = await port(nextId)
    cloud.keyServices = () =>
      Effect.succeed({ mailbox: () => receiving, history: () => cloud.history })
    assert.equal(appended.length, 2)
    assert.equal(await run(peer.bootstrap.deviceCredential(workspaceId)), credential)
    assert.equal(nextId, pending.workspaces[0].deviceId)
    cloud.pairingClaim = () => Effect.fail(new Error('offline'))
    await assert.rejects(run(retry.accountPairingRequest()))
    cloud.pairingClaim = claim
    const table = source === 'history' ? 'personal_join_histories' : 'personal_join_checkpoints'
    const interrupt = receipt ? 'DELETE ON revoked_devices' : `INSERT ON ${table}`
    f.db(peer, 'creations.sqlite', (db) =>
      db.exec(
        `CREATE TRIGGER interrupt_install BEFORE ${interrupt} BEGIN SELECT RAISE(ABORT, 'disk full'); END`
      )
    )
    assert.equal((await run(retry.accountPairingRequest())).status, 'waiting')
    assert.deepEqual(
      f.db(peer, 'creations.sqlite', (db) =>
        db
          .prepare('SELECT pin,request_hex FROM personal_joins WHERE workspace_id=?')
          .get(workspaceId)
      ),
      saved
    )
    assert.equal(await run(peer.bootstrap.deviceCredential(workspaceId)), credential)
    f.db(peer, 'creations.sqlite', (db) => db.exec('DROP TRIGGER interrupt_install'))
    if (receipt)
      assert.equal(await run(peer.bootstrap.removedReason(workspaceId)), 'device_revoked')
    else await peer.attach(workspaceId)
    assert.equal((await run(retry.accountPairingRequest())).status, 'joined')
    assert.equal(await run(peer.bootstrap.removedReason(workspaceId)), null)
    assert.equal(peer.readers.has(workspaceId), false)
    const replacement = await run(peer.host.open(workspaceId))
    assert.equal(replacement.epoch, 1)
    assert.equal(replacement.hasCurrentKey, true)
    assert.equal(replacement.deviceId, nextId)
    assert.deepEqual(
      f.db(peer, 'creations.sqlite', (db) =>
        db
          .prepare('SELECT pin,request_hex FROM archived_personal_joins WHERE workspace_id=?')
          .get(workspaceId)
      ),
      saved
    )
    assert.equal(replacement.membershipId, original.membershipId)
    assert.notEqual(replacement.deviceId, original.deviceId)
    assert.equal((await ledger()).classifyDevice(original.deviceId), 'revoked')
    assert.notEqual(await run(peer.bootstrap.deviceCredential(workspaceId)), credential)
    await peer.close()
    const restarted = await f.open('new-device')
    assert.equal((await run(restarted.host.open(workspaceId))).deviceId, replacement.deviceId)
    assert.deepEqual(await read(restarted.host, oldFrame), new Uint8Array([1, 2, 0]))
    assert.deepEqual(await read(restarted.host, newFrame), new Uint8Array([1, 2, 1]))
    assert.deepEqual(
      await read(approver.host, await seal(restarted.host, 1)),
      new Uint8Array([1, 2, 1])
    )
    assert.equal((await run(restarted.host.open('other-workspace'))).deviceId, other.deviceId)
  })
}
