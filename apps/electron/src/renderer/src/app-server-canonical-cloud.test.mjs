import assert from 'node:assert/strict'
import test from 'node:test'
import {
  JSONRPC_ERROR_CODES,
  METHOD_ADMISSION_DECIDE,
  METHOD_AUTH_CANCEL,
  METHOD_AUTH_RETRY,
  METHOD_AUTH_SIGN_OUT,
  METHOD_AUTH_START,
  METHOD_LEDGER_AUDIT,
  METHOD_LEDGER_COMPARE,
  METHOD_MACHINE_RESOLVE_CONFLICTS,
  METHOD_PAIRING_START,
  METHOD_WORKSPACE_CREATE,
  METHOD_WORKSPACE_RECONNECT,
  METHOD_WORKSPACE_SELECT
} from '@lody/shared/app-server-wire'
import {
  getCanonicalCloudTransport,
  isCanonicalCloudUnsupportedError,
  setCanonicalCloudTransport
} from '../../../../../packages/components/src/providers/canonical-cloud-registry.ts'
import { BridgePortClosedError, BridgeRpcClientError } from './app-server-bridge-client.ts'
import {
  CanonicalCloudRpcError,
  createCanonicalCloudTransport
} from './app-server-canonical-cloud.ts'

const HEX64_A = 'aa'.repeat(32)
const HEX64_B = 'bb'.repeat(32)
const HEX64_C = 'cc'.repeat(32)
const HEX64_D = 'dd'.repeat(32)
const HEX32_R = '12'.repeat(16)

function createMockBridge(handler) {
  const calls = []
  return {
    calls,
    request(method, params, options) {
      calls.push({ method, params, options })
      return handler(method, params, options)
    }
  }
}

test('dispatches all 12 canonical Spec §3.2 methods with exact camelCase payloads and control lane flags', async () => {
  const replies = {
    [METHOD_AUTH_START]: { attemptId: 'att-1', state: 'pending', nextStep: 'browserRedirect' },
    [METHOD_AUTH_CANCEL]: {
      attemptId: 'att-1',
      cancelled: true,
      redemptionOutcome: 'notRedeemed'
    },
    [METHOD_AUTH_RETRY]: {
      accountState: 'verified',
      cloudState: 'connected',
      directoryState: 'ready',
      verifiedAtMs: 1_700_000_000_000
    },
    [METHOD_AUTH_SIGN_OUT]: {
      localSignedOut: true,
      credentialsCleared: true,
      remoteCleanup: 'completed'
    },
    [METHOD_WORKSPACE_SELECT]: {
      workspaceId: 'ws-1',
      selected: true,
      accessState: 'authorized',
      encrypted: true
    },
    [METHOD_WORKSPACE_CREATE]: {
      requestId: 'req-1',
      creationState: 'prepared',
      paymentState: 'unknown',
      deviceSetupState: 'prepared',
      backupState: 'pending',
      workspaceId: 'ws-new',
      genesisHash: HEX64_A
    },
    [METHOD_WORKSPACE_RECONNECT]: {
      workspaceId: 'ws-1',
      result: 'joined',
      reason: 'alreadyConnecting'
    },
    [METHOD_PAIRING_START]: {
      workspaceId: 'ws-1',
      attemptId: 'pair-1',
      state: 'waitingForPeer',
      expiresAtMs: 1_700_000_060_000
    },
    [METHOD_ADMISSION_DECIDE]: {
      workspaceId: 'ws-1',
      requestId: 'join-1',
      decision: 'reject',
      admitted: false,
      keyDelivery: 'notApplicable'
    },
    [METHOD_MACHINE_RESOLVE_CONFLICTS]: {
      workspaceId: 'ws-1',
      resolved: true,
      remainingConflicts: 0,
      executionEligible: true
    },
    [METHOD_LEDGER_AUDIT]: {
      workspaceId: 'ws-1',
      status: 'gapDetected',
      verifiedPosition: 1,
      recordCount: 4,
      hasGaps: true,
      gapPositions: [2],
      genesisHash: HEX64_A
    },
    [METHOD_LEDGER_COMPARE]: {
      workspaceId: 'ws-1',
      relationship: 'olderWithProvenPrefix',
      provenPrefixPosition: 1,
      leftPosition: 1,
      rightPosition: 5
    }
  }

  const bridge = createMockBridge(async (method) => replies[method])
  const transport = createCanonicalCloudTransport({ bridge })

  const r1 = await transport.authStart({
    attemptId: 'att-1',
    method: 'browser',
    installationId: 'inst-1',
    redirectPurpose: 'desktopSignIn',
    password: 'should-not-be-forwarded'
  })
  assert.deepEqual(r1, replies[METHOD_AUTH_START])

  const r2 = await transport.authCancel({ attemptId: 'att-1', token: 'drop-me' })
  assert.deepEqual(r2, replies[METHOD_AUTH_CANCEL])

  const r3 = await transport.authRetry({ attemptId: 'att-1', accountGeneration: 3 })
  assert.deepEqual(r3, replies[METHOD_AUTH_RETRY])

  const r4 = await transport.authSignOut({
    expectedAccountGeneration: 3,
    scope: 'currentAccount'
  })
  assert.deepEqual(r4, replies[METHOD_AUTH_SIGN_OUT])

  const r5 = await transport.workspaceSelect({
    workspaceId: 'ws-1',
    windowId: 'win-1',
    targetSessionId: 'sess-1',
    waitForUnlock: false
  })
  assert.deepEqual(r5, replies[METHOD_WORKSPACE_SELECT])

  const r6 = await transport.workspaceCreate({
    requestId: 'req-1',
    name: 'Encrypted Team',
    slug: 'encrypted-team',
    mode: 'encrypted',
    accountId: 'acct-1',
    resume: false,
    kek: 'drop-me'
  })
  assert.deepEqual(r6, replies[METHOD_WORKSPACE_CREATE])

  const r7 = await transport.workspaceReconnect({ workspaceId: 'ws-1' })
  assert.deepEqual(r7, replies[METHOD_WORKSPACE_RECONNECT])

  const r8 = await transport.pairingStart({
    workspaceId: 'ws-1',
    attemptId: 'pair-1',
    mode: 'showCode',
    pairingString: 'drop-me'
  })
  assert.deepEqual(r8, replies[METHOD_PAIRING_START])

  const r9 = await transport.admissionDecide({
    workspaceId: 'ws-1',
    requestId: 'join-1',
    deviceId: 'dev-1',
    observedKeyPackageVersion: 'kp-v1',
    decision: 'reject',
    privateKey: 'drop-me'
  })
  assert.deepEqual(r9, replies[METHOD_ADMISSION_DECIDE])

  const r10 = await transport.machineResolveConflicts({
    workspaceId: 'ws-1',
    targetMachineDeviceIdHex: HEX64_A,
    conflictSignerDeviceIdHex: HEX64_B,
    conflictPosition: 7,
    localHeadHex: HEX64_C,
    claimedHeadHex: HEX64_D,
    requestIdHex: HEX32_R,
    signature: 'drop-me'
  })
  assert.deepEqual(r10, replies[METHOD_MACHINE_RESOLVE_CONFLICTS])

  const r11 = await transport.ledgerAudit({
    workspaceId: 'ws-1',
    scope: 'fromGenesis',
    expectedGenesisHash: HEX64_A,
    recordsHex: ['deadbeef']
  })
  assert.deepEqual(r11, replies[METHOD_LEDGER_AUDIT])

  const r12 = await transport.ledgerCompare({
    workspaceId: 'ws-1',
    leftPosition: 1,
    rightPosition: 5,
    expectedGenesisHash: HEX64_A
  })
  assert.deepEqual(r12, replies[METHOD_LEDGER_COMPARE])

  assert.equal(bridge.calls.length, 12)
  assert.deepEqual(
    bridge.calls.map((c) => c.method),
    [
      METHOD_AUTH_START,
      METHOD_AUTH_CANCEL,
      METHOD_AUTH_RETRY,
      METHOD_AUTH_SIGN_OUT,
      METHOD_WORKSPACE_SELECT,
      METHOD_WORKSPACE_CREATE,
      METHOD_WORKSPACE_RECONNECT,
      METHOD_PAIRING_START,
      METHOD_ADMISSION_DECIDE,
      METHOD_MACHINE_RESOLVE_CONFLICTS,
      METHOD_LEDGER_AUDIT,
      METHOD_LEDGER_COMPARE
    ]
  )

  // Only auth/cancel and auth/signOut use control: true.
  const controlMethods = bridge.calls
    .filter((c) => c.options?.control === true)
    .map((c) => c.method)
  assert.deepEqual(controlMethods, [METHOD_AUTH_CANCEL, METHOD_AUTH_SIGN_OUT])
  assert.equal(bridge.calls.filter((c) => c.options?.control === false).length, 10)

  // Allowlisted payloads never forward injected secret fields.
  assert.equal('password' in bridge.calls[0].params, false)
  assert.equal('token' in bridge.calls[1].params, false)
  assert.equal('kek' in bridge.calls[5].params, false)
  assert.equal('pairingString' in bridge.calls[7].params, false)
  assert.equal('privateKey' in bridge.calls[8].params, false)
  assert.equal('signature' in bridge.calls[9].params, false)
  assert.equal('recordsHex' in bridge.calls[10].params, false)

  assert.deepEqual(bridge.calls[0].params, {
    attemptId: 'att-1',
    method: 'browser',
    installationId: 'inst-1',
    redirectPurpose: 'desktopSignIn'
  })
  assert.deepEqual(bridge.calls[9].params, {
    workspaceId: 'ws-1',
    targetMachineDeviceIdHex: HEX64_A,
    conflictSignerDeviceIdHex: HEX64_B,
    conflictPosition: 7,
    localHeadHex: HEX64_C,
    claimedHeadHex: HEX64_D,
    requestIdHex: HEX32_R
  })
})

test('handles optional workspaceId on pairing/start and omitted optional params on authRetry/authSignOut', async () => {
  const bridge = createMockBridge(async (method) => {
    if (method === METHOD_PAIRING_START) {
      return { attemptId: 'pair-acct', state: 'pending' }
    }
    if (method === METHOD_AUTH_RETRY) {
      return { accountState: 'cacheOnly', cloudState: 'offline', directoryState: 'cached' }
    }
    return { localSignedOut: true, credentialsCleared: true, remoteCleanup: 'notApplicable' }
  })
  const transport = createCanonicalCloudTransport({ bridge })

  const pairWithoutWs = await transport.pairingStart({ attemptId: 'pair-acct' })
  assert.deepEqual(pairWithoutWs, { attemptId: 'pair-acct', state: 'pending' })
  assert.deepEqual(bridge.calls[0].params, { attemptId: 'pair-acct' })
  assert.equal('workspaceId' in bridge.calls[0].params, false)

  await transport.authRetry()
  assert.deepEqual(bridge.calls[1].params, {})

  await transport.authSignOut()
  assert.deepEqual(bridge.calls[2].params, {})
})

test('rejects invalid slugs, non-lower-hex hashes, control chars, and whitespace-padded IDs client-side', async () => {
  const bridge = createMockBridge(async () => {
    throw new Error('bridge should not be called for invalid params')
  })
  const transport = createCanonicalCloudTransport({ bridge })

  const expectInvalid = async (promise) => {
    await assert.rejects(promise, (err) => {
      assert.ok(err instanceof CanonicalCloudRpcError)
      assert.equal(err.code, 'invalidRequest')
      assert.equal(err.rpcCode, JSONRPC_ERROR_CODES.INVALID_PARAMS)
      assert.equal(err.retryable, false)
      assert.equal(isCanonicalCloudUnsupportedError(err), false)
      return true
    })
  }

  // Control characters
  await expectInvalid(transport.authStart({ attemptId: 'att\n1', method: 'browser' }))
  // Leading/trailing whitespace or empty ID
  await expectInvalid(transport.authCancel({ attemptId: ' att-1 ' }))
  await expectInvalid(transport.workspaceReconnect({ workspaceId: '' }))
  // Multi-byte UTF-8 length overflow
  await expectInvalid(transport.authStart({ attemptId: 'é'.repeat(65), method: 'browser' }))
  // Invalid slugs
  for (const slug of ['', '-bad', 'bad-', 'bad--slug', 'Bad-Slug', 'bad_slug', 'a'.repeat(129)]) {
    await expectInvalid(
      transport.workspaceCreate({
        requestId: 'req-1',
        name: 'Team',
        slug,
        mode: 'encrypted'
      })
    )
  }
  // Non-lower-hex or wrong-length hashes
  await expectInvalid(
    transport.machineResolveConflicts({
      workspaceId: 'ws-1',
      targetMachineDeviceIdHex: 'AA'.repeat(32),
      conflictSignerDeviceIdHex: HEX64_B,
      conflictPosition: 0,
      localHeadHex: HEX64_C,
      claimedHeadHex: HEX64_D
    })
  )
  await expectInvalid(
    transport.machineResolveConflicts({
      workspaceId: 'ws-1',
      targetMachineDeviceIdHex: HEX64_A,
      conflictSignerDeviceIdHex: HEX64_B,
      conflictPosition: 0,
      localHeadHex: HEX64_C,
      claimedHeadHex: HEX64_D,
      requestIdHex: 'ab'.repeat(15)
    })
  )
  await expectInvalid(
    transport.ledgerAudit({ workspaceId: 'ws-1', expectedGenesisHash: 'not-hex' })
  )
  await expectInvalid(
    transport.ledgerCompare({
      workspaceId: 'ws-1',
      leftPosition: -1,
      rightPosition: 2
    })
  )

  assert.equal(bridge.calls.length, 0)
})

test('rejects malformed or secret-leaking server replies with unconfirmed and strips extra keys', async () => {
  const cases = [
    // Non-object reply
    [() => transport.authCancel({ attemptId: 'att-1' }), null],
    // Missing / invalid enum field
    [
      () => transport.workspaceSelect({ workspaceId: 'ws-1' }),
      { workspaceId: 'ws-1', selected: true, accessState: 'madeUpState', encrypted: false }
    ],
    // Forbidden secret keys leaked by server
    [
      () => transport.pairingStart({ attemptId: 'pair-1', workspaceId: 'ws-1' }),
      { attemptId: 'pair-1', state: 'pending', pairingString: 'lody://secret' }
    ],
    [
      () => transport.workspaceCreate({ requestId: 'r1', name: 'T', slug: 't', mode: 'encrypted' }),
      {
        requestId: 'r1',
        creationState: 'prepared',
        paymentState: 'unknown',
        deviceSetupState: 'prepared',
        backupState: 'pending',
        genesisRecordHex: 'deadbeef'
      }
    ],
    [
      () => transport.ledgerAudit({ workspaceId: 'ws-1' }),
      {
        workspaceId: 'ws-1',
        status: 'complete',
        recordCount: 1,
        hasGaps: false,
        stateHex: 'cafe',
        recordsHex: ['babe']
      }
    ],
    [
      () => transport.authStart({ attemptId: 'att-1', method: 'browser' }),
      { attemptId: 'att-1', state: 'pending', token: 'tok-123' }
    ],
    // Oversized gapPositions array
    [
      () => transport.ledgerAudit({ workspaceId: 'ws-1' }),
      {
        workspaceId: 'ws-1',
        status: 'gapDetected',
        recordCount: 65,
        hasGaps: true,
        gapPositions: Array.from({ length: 65 }, (_, i) => i)
      }
    ],
    // Invalid genesisHash in response
    [
      () => transport.ledgerAudit({ workspaceId: 'ws-1' }),
      {
        workspaceId: 'ws-1',
        status: 'complete',
        recordCount: 1,
        hasGaps: false,
        genesisHash: 'UPPER'.repeat(13).slice(0, 64)
      }
    ]
  ]

  let nextReply
  const bridge = createMockBridge(async () => nextReply)
  const transport = createCanonicalCloudTransport({ bridge })

  for (const [invoke, reply] of cases) {
    nextReply = reply
    await assert.rejects(invoke(), (err) => {
      assert.ok(err instanceof CanonicalCloudRpcError)
      assert.equal(err.code, 'unconfirmed')
      assert.equal(err.retryable, false)
      assert.equal(isCanonicalCloudUnsupportedError(err), false)
      return true
    })
  }

  // Omitted gapPositions defaults to [], and benign extra non-secret fields are stripped.
  nextReply = {
    workspaceId: 'ws-1',
    status: 'complete',
    recordCount: 2,
    hasGaps: false,
    extraUnknown: 'ignored'
  }
  const clean = await transport.ledgerAudit({ workspaceId: 'ws-1' })
  assert.deepEqual(clean, {
    workspaceId: 'ws-1',
    status: 'complete',
    recordCount: 2,
    hasGaps: false,
    gapPositions: []
  })
  assert.equal('extraUnknown' in clean, false)
})

test('maps JSON-RPC errors honestly and distinguishes unsupported from auth/stale/invalidRequest/unconfirmed', async () => {
  const cases = [
    {
      thrown: new BridgeRpcClientError({
        code: -32005,
        message: 'unsupported',
        data: { code: 'unsupported', retryable: false }
      }),
      code: 'unsupported',
      rpcCode: -32005,
      retryable: false,
      unsupported: true
    },
    {
      thrown: new BridgeRpcClientError({
        code: -32601,
        message: 'method not found'
      }),
      code: 'unsupported',
      rpcCode: -32601,
      retryable: false,
      unsupported: true
    },
    {
      thrown: new BridgeRpcClientError({
        code: -32005,
        message: 'unconfirmed',
        data: { code: 'unconfirmed', retryable: false }
      }),
      code: 'unconfirmed',
      rpcCode: -32005,
      retryable: false,
      unsupported: false
    },
    {
      thrown: new BridgeRpcClientError({
        code: -32001,
        message: 'unauthorized',
        data: { code: 'unauthorized', retryable: false }
      }),
      code: 'unauthorized',
      rpcCode: -32001,
      retryable: false,
      unsupported: false
    },
    {
      thrown: new BridgeRpcClientError({
        code: -32004,
        message: 'stale',
        data: { code: 'stale', retryable: false }
      }),
      code: 'stale',
      rpcCode: -32004,
      retryable: false,
      unsupported: false
    },
    {
      thrown: new BridgeRpcClientError({
        code: -32602,
        message: 'invalidRequest',
        data: { code: 'invalidRequest', retryable: false }
      }),
      code: 'invalidRequest',
      rpcCode: -32602,
      retryable: false,
      unsupported: false
    },
    {
      thrown: new BridgeRpcClientError({
        code: -32001,
        message: 'busy'
      }),
      code: 'busy',
      rpcCode: -32001,
      retryable: true,
      unsupported: false
    },
    {
      thrown: new BridgeRpcClientError({
        code: -32008,
        message: 'notFound'
      }),
      code: 'notFound',
      rpcCode: -32008,
      retryable: false,
      unsupported: false
    },
    {
      thrown: new BridgePortClosedError('port gone'),
      code: 'closed',
      rpcCode: undefined,
      retryable: false,
      unsupported: false
    }
  ]

  let nextErr
  const bridge = createMockBridge(async () => {
    throw nextErr
  })
  const transport = createCanonicalCloudTransport({ bridge })

  for (const tc of cases) {
    nextErr = tc.thrown
    await assert.rejects(transport.workspaceReconnect({ workspaceId: 'ws-1' }), (err) => {
      assert.ok(err instanceof CanonicalCloudRpcError)
      assert.equal(err.code, tc.code)
      assert.equal(err.rpcCode, tc.rpcCode)
      assert.equal(err.retryable, tc.retryable)
      assert.equal(isCanonicalCloudUnsupportedError(err), tc.unsupported)
      return true
    })
  }

  // Raw JSON-RPC helper checks
  assert.equal(isCanonicalCloudUnsupportedError({ code: -32005 }), true)
  assert.equal(isCanonicalCloudUnsupportedError({ code: -32601 }), true)
  assert.equal(
    isCanonicalCloudUnsupportedError({ code: -32005, data: { code: 'unconfirmed' } }),
    false
  )
  assert.equal(isCanonicalCloudUnsupportedError({ code: -32004 }), false)
})

test('fails closed with closed error before and after an in-flight call when disposed', async () => {
  let disposed = false
  let resolveInFlight
  const bridge = createMockBridge(
    () =>
      new Promise((resolve) => {
        resolveInFlight = resolve
      })
  )
  const transport = createCanonicalCloudTransport({
    bridge,
    isDisposed: () => disposed
  })

  const inFlight = transport.workspaceReconnect({ workspaceId: 'ws-1' })
  assert.equal(bridge.calls.length, 1)

  disposed = true
  resolveInFlight({ workspaceId: 'ws-1', result: 'joined' })

  await assert.rejects(inFlight, (err) => {
    assert.ok(err instanceof CanonicalCloudRpcError)
    assert.equal(err.code, 'closed')
    assert.equal(err.retryable, false)
    return true
  })

  await assert.rejects(transport.authSignOut({ scope: 'currentAccount' }), (err) => {
    assert.ok(err instanceof CanonicalCloudRpcError)
    assert.equal(err.code, 'closed')
    return true
  })
  assert.equal(bridge.calls.length, 1)
})

test('registry getter/setter stores and clears active transport', () => {
  const prev = getCanonicalCloudTransport()
  try {
    const transport = createCanonicalCloudTransport({
      bridge: createMockBridge(async () => ({}))
    })
    setCanonicalCloudTransport(transport)
    assert.equal(getCanonicalCloudTransport(), transport)
    setCanonicalCloudTransport(null)
    assert.equal(getCanonicalCloudTransport(), null)
  } finally {
    setCanonicalCloudTransport(prev)
  }
})
