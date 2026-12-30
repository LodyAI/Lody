import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { NextPersonalPairing } from './next-personal-pairing.ts'

function createFakeOwner() {
  let closed = false
  let wcDestroyed = false
  const webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => wcDestroyed,
    destroy: () => {
      wcDestroyed = true
      webContents.emit('destroyed')
    }
  })
  const owner = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => closed,
    close: () => {
      closed = true
      owner.emit('closed')
    }
  })
  return owner
}

function baseParams(overrides = {}) {
  return {
    connectionId: 'conn-1',
    attemptId: 'att-1',
    workspaceId: 'ws-1',
    workspaceName: 'Team Workspace',
    expiresAt: 10_000,
    ...overrides
  }
}

async function runScanStep(
  pairing,
  owner,
  attemptId,
  overrides = {},
  signal = new AbortController().signal
) {
  return pairing.handle(baseParams({ kind: 'scan', attemptId, ...overrides }), owner, signal)
}

void test('show displays sanitized labels, pairingString, and verificationCode in parented native dialog', async () => {
  const owner = createFakeOwner()
  const calls = []
  const pairing = new NextPersonalPairing({
    now: () => 1_000,
    showMessageBox: async (win, options) => {
      calls.push({ win, options })
      return { response: 1, checkboxChecked: false }
    }
  })
  const result = await pairing.handle(
    baseParams({
      kind: 'show',
      workspaceName: 'Team\u202e\u200b\nWorkspace',
      pairingString: 'ABCD-EFGH-1234',
      verificationCode: '123-456'
    }),
    owner,
    new AbortController().signal
  )
  assert.deepEqual(result, { attemptId: 'att-1', action: 'shown' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].win, owner)
  assert.equal(calls[0].options.defaultId, 0)
  assert.equal(calls[0].options.cancelId, 0)
  assert.equal(calls[0].options.noLink, true)
  assert.match(calls[0].options.detail, /Workspace: Team Workspace/)
  assert.match(calls[0].options.detail, /Workspace ID: ws-1/)
  assert.match(calls[0].options.detail, /ABCD-EFGH-1234/)
  assert.match(calls[0].options.detail, /123-456/)
  assert.equal(calls[0].options.detail.includes('\u202e'), false)
  assert.equal(calls[0].options.detail.includes('\u200b'), false)

  // show is strictly one-shot and cannot be followed by confirm or another show.
  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'confirm',
          attemptId: 'att-1',
          deviceName: 'Mac',
          verificationCode: '123-456'
        }),
        owner,
        new AbortController().signal
      ),
    /pairing_replayed/
  )
})

void test('scan allows exactly one matching confirm for the same attemptId, then settles against replay', async () => {
  const owner = createFakeOwner()
  let nextResponse = 2
  const details = []
  const pairing = new NextPersonalPairing({
    now: () => 1_000,
    scanPairingString: async () => 'WXYZ-9876-5432',
    showMessageBox: async (_win, options) => {
      details.push(options.detail)
      return { response: nextResponse, checkboxChecked: false }
    }
  })

  for (const [attemptId, response, expected] of [
    ['att-approve', 2, 'approve'],
    ['att-decline', 1, 'decline'],
    ['att-cancel', 0, 'cancel']
  ]) {
    nextResponse = response
    assert.deepEqual(await runScanStep(pairing, owner, attemptId), {
      attemptId,
      action: 'scanned',
      pairingString: 'WXYZ-9876-5432'
    })
    assert.deepEqual(
      await pairing.handle(
        baseParams({
          kind: 'confirm',
          attemptId,
          deviceName: attemptId === 'att-approve' ? 'Alice\u202eMacBook' : 'Laptop',
          verificationCode: '654-321',
          expiresAt: 9_000
        }),
        owner,
        new AbortController().signal
      ),
      { attemptId, action: expected }
    )
    // Second confirm and second scan with the same attemptId must fail.
    await assert.rejects(
      () =>
        pairing.handle(
          baseParams({
            kind: 'confirm',
            attemptId,
            deviceName: 'Laptop',
            verificationCode: '654-321'
          }),
          owner,
          new AbortController().signal
        ),
      /pairing_replayed/
    )
    await assert.rejects(() => runScanStep(pairing, owner, attemptId), /pairing_replayed/)
  }

  assert.match(details[0], /Device: AliceMacBook/)
  assert.match(details[0], /Workspace ID: ws-1/)
  assert.match(details[0], /654-321/)
})

void test('confirm rejects unsolicited attempts, mismatched owner/connection/workspace, extended deadline, and mid-gap invalidation', async () => {
  const ownerA = createFakeOwner()
  const ownerB = createFakeOwner()
  let nowMs = 1_000
  const pairing = new NextPersonalPairing({
    now: () => nowMs,
    scanPairingString: async () => 'ABCD-EFGH-1234',
    showMessageBox: async () => ({ response: 2, checkboxChecked: false })
  })

  // Unsolicited confirm without a prior scan is refused.
  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'confirm',
          attemptId: 'unsolicited',
          deviceName: 'Mac',
          verificationCode: '111-222'
        }),
        ownerA,
        new AbortController().signal
      ),
    /pairing_confirm_unsolicited/
  )

  // Mismatches retire the pending attempt immediately.
  const mismatchCases = [
    { name: 'wrong connectionId', owner: ownerA, overrides: { connectionId: 'conn-other' } },
    { name: 'wrong workspaceId', owner: ownerA, overrides: { workspaceId: 'ws-other' } },
    { name: 'wrong window', owner: ownerB, overrides: {} },
    { name: 'extended expiresAt', owner: ownerA, overrides: { expiresAt: 10_001 } }
  ]
  for (const [idx, c] of mismatchCases.entries()) {
    const attemptId = `mm-${idx}`
    assert.equal((await runScanStep(pairing, ownerA, attemptId)).action, 'scanned')
    await assert.rejects(
      () =>
        pairing.handle(
          baseParams({
            kind: 'confirm',
            attemptId,
            deviceName: 'Mac',
            verificationCode: '111-222',
            ...c.overrides
          }),
          c.owner,
          new AbortController().signal
        ),
      /pairing_confirm_mismatch/,
      c.name
    )
    await assert.rejects(
      () =>
        pairing.handle(
          baseParams({
            kind: 'confirm',
            attemptId,
            deviceName: 'Mac',
            verificationCode: '111-222'
          }),
          ownerA,
          new AbortController().signal
        ),
      /pairing_replayed/,
      `${c.name} retired`
    )
  }

  // Lifecycle invalidation BETWEEN scan and confirm retires the attempt.
  const gapCases = [
    {
      name: 'main-frame nav between steps',
      run: (w) => w.webContents.emit('did-start-navigation', {}, 'file:///x', false, true)
    },
    { name: 'crash between steps', run: (w) => w.webContents.emit('render-process-gone') },
    { name: 'signal abort between steps', run: (_w, ac) => ac.abort() }
  ]
  for (const [idx, c] of gapCases.entries()) {
    const w = createFakeOwner()
    const ac = new AbortController()
    const attemptId = `gap-${idx}`
    assert.equal((await runScanStep(pairing, w, attemptId, {}, ac.signal)).action, 'scanned')
    c.run(w, ac)
    await assert.rejects(
      () =>
        pairing.handle(
          baseParams({
            kind: 'confirm',
            attemptId,
            deviceName: 'Mac',
            verificationCode: '111-222'
          }),
          w,
          new AbortController().signal
        ),
      /pairing_replayed/,
      c.name
    )
  }

  // Expiry between scan and confirm rejects with pairing_expired.
  assert.equal(
    (await runScanStep(pairing, ownerA, 'gap-exp', { expiresAt: 2_000 })).action,
    'scanned'
  )
  nowMs = 2_000
  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'confirm',
          attemptId: 'gap-exp',
          deviceName: 'Mac',
          verificationCode: '111-222',
          expiresAt: 5_000
        }),
        ownerA,
        new AbortController().signal
      ),
    /pairing_expired/
  )
})

void test('scan refuses when no trusted channel exists and cancels/retires on error or bad output', async () => {
  const owner = createFakeOwner()
  const unavailable = new NextPersonalPairing({ now: () => 1_000 })
  await assert.rejects(
    () => unavailable.handle(baseParams({ kind: 'scan' }), owner, new AbortController().signal),
    /pairing_scan_unavailable/
  )

  let nextScan = 'bad\u202ecode'
  const pairing = new NextPersonalPairing({
    now: () => 1_000,
    scanPairingString: async () => {
      if (nextScan === 'THROW') throw new Error('secret-code-leak')
      return nextScan
    },
    showMessageBox: async () => ({ response: 2, checkboxChecked: false })
  })

  for (const [attemptId, value] of [
    ['scan-bidi', 'bad\u202ecode'],
    ['scan-err', 'THROW'],
    ['scan-null', null]
  ]) {
    nextScan = value
    assert.deepEqual(await runScanStep(pairing, owner, attemptId), { attemptId, action: 'cancel' })
    await assert.rejects(
      () =>
        pairing.handle(
          baseParams({
            kind: 'confirm',
            attemptId,
            deviceName: 'Mac',
            verificationCode: '111-222'
          }),
          owner,
          new AbortController().signal
        ),
      /pairing_replayed/
    )
  }
})

void test('lifecycle invalidation during confirm dialog returns cancel and ignores late approval', async () => {
  const cases = [
    { name: 'owner closed', trigger: (owner) => owner.close() },
    {
      name: 'main-frame navigation',
      trigger: (owner) =>
        owner.webContents.emit('did-start-navigation', {}, 'file:///x', false, true)
    },
    {
      name: 'render-process-gone',
      trigger: (owner) => owner.webContents.emit('render-process-gone')
    },
    { name: 'abort signal', trigger: (_owner, ac) => ac.abort() }
  ]

  for (const [idx, c] of cases.entries()) {
    const owner = createFakeOwner()
    const ac = new AbortController()
    let seenAborted = false
    const attemptId = `life-${idx}`
    const pairing = new NextPersonalPairing({
      now: () => 1_000,
      scanPairingString: async () => 'ABCD-EFGH-1234',
      showMessageBox: async (_win, options) => {
        options.signal.addEventListener('abort', () => {
          seenAborted = true
        })
        c.trigger(owner, ac)
        return { response: 2, checkboxChecked: false }
      }
    })
    assert.equal((await runScanStep(pairing, owner, attemptId, {}, ac.signal)).action, 'scanned')
    const result = await pairing.handle(
      baseParams({
        kind: 'confirm',
        attemptId,
        deviceName: 'Mac',
        verificationCode: '111-222'
      }),
      owner,
      ac.signal
    )
    assert.equal(seenAborted, true, c.name)
    assert.deepEqual(result, { attemptId, action: 'cancel' }, c.name)
  }

  // In-place and subframe navigations must NOT cancel the active prompt.
  const owner = createFakeOwner()
  const pairing = new NextPersonalPairing({
    now: () => 1_000,
    scanPairingString: async () => 'ABCD-EFGH-1234',
    showMessageBox: async () => {
      owner.webContents.emit('did-start-navigation', {}, 'file:///x#hash', true, true)
      owner.webContents.emit('did-start-navigation', {}, 'file:///sub', false, false)
      return { response: 2, checkboxChecked: false }
    }
  })
  assert.equal((await runScanStep(pairing, owner, 'non-fatal-nav')).action, 'scanned')
  assert.deepEqual(
    await pairing.handle(
      baseParams({
        kind: 'confirm',
        attemptId: 'non-fatal-nav',
        deviceName: 'Mac',
        verificationCode: '111-222'
      }),
      owner,
      new AbortController().signal
    ),
    { attemptId: 'non-fatal-nav', action: 'approve' }
  )
})

void test('rejects unknown fields, unsafe pairing codes, concurrent prompts, and replayed attemptIds', async () => {
  const owner = createFakeOwner()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const pairing = new NextPersonalPairing({
    now: () => 1_000,
    showMessageBox: async () => {
      await gate
      return { response: 1, checkboxChecked: false }
    }
  })

  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'show',
          pairingString: 'ABCD-1234',
          verificationCode: '123',
          lookupId: 'forbidden'
        }),
        owner,
        new AbortController().signal
      ),
    /pairing_invalid_request/
  )

  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'show',
          pairingString: 'ABCD\u202e1234',
          verificationCode: '123'
        }),
        owner,
        new AbortController().signal
      ),
    /pairing_invalid_request/
  )

  const first = pairing.handle(
    baseParams({
      kind: 'show',
      attemptId: 'dup-1',
      pairingString: 'ABCD-1234',
      verificationCode: '123'
    }),
    owner,
    new AbortController().signal
  )
  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'show',
          attemptId: 'dup-2',
          pairingString: 'ABCD-1234',
          verificationCode: '123'
        }),
        owner,
        new AbortController().signal
      ),
    /pairing_busy/
  )
  release()
  assert.deepEqual(await first, { attemptId: 'dup-1', action: 'shown' })

  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'show',
          attemptId: 'dup-1',
          pairingString: 'ABCD-1234',
          verificationCode: '123'
        }),
        owner,
        new AbortController().signal
      ),
    /pairing_replayed/
  )
})

void test('expiry during scan settlement discards pairingString and retires attemptId', async () => {
  const owner = createFakeOwner()
  let nowMs = 1_000
  const pairing = new NextPersonalPairing({
    now: () => nowMs,
    scanPairingString: async () => {
      nowMs = 10_000
      return 'SECRET-LATE-CODE'
    },
    showMessageBox: async () => ({ response: 2, checkboxChecked: false })
  })
  const result = await pairing.handle(
    baseParams({ kind: 'scan', attemptId: 'late-scan-exp', expiresAt: 10_000 }),
    owner,
    new AbortController().signal
  )
  assert.deepEqual(result, { attemptId: 'late-scan-exp', action: 'cancel' })
  assert.equal('pairingString' in result, false)

  nowMs = 1_500
  await assert.rejects(
    () =>
      pairing.handle(
        baseParams({
          kind: 'confirm',
          attemptId: 'late-scan-exp',
          deviceName: 'Mac',
          verificationCode: '111-222',
          expiresAt: 10_000
        }),
        owner,
        new AbortController().signal
      ),
    /pairing_replayed/
  )
})
