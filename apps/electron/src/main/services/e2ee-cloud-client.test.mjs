import { E2eeDeviceRevokedError, E2eeMemberRemovedError } from './e2ee-cloud-errors.mts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { Bytes, encodeCbor, hashRecordBytes } from '@lody/e2ee-core/protocol'
import { encodeEpochStagedGroup } from '@lody/e2ee-core/host'
import { Effect, Fiber, Result, Scope, Exit } from 'effect'
import { TestClock } from 'effect/testing'
import { recoveryVaultFailure } from './e2ee-recovery-vault.mts'
import { makeE2eeCloudClient } from './e2ee-cloud-client.mts'
import { decodePersonalRequest } from '@lody/e2ee-client'

const access = { workspaceId: 'workspace', credential: 'synthetic-device-credential' }
const target = { genesis: '11'.repeat(32), epoch: 0, recipient: '22'.repeat(32) }
const sender = '33'.repeat(32)
const token = async () => ({ data: { token: 'synthetic-auth-jwt' } })
const response = (value) => Response.json({ status: 'success', value })
const build = (fetch, overrides = {}) =>
  makeE2eeCloudClient({
    platformKind: 'cloud',
    deploymentUrl: 'https://synthetic.convex.cloud',
    convexToken: token,
    fetch,
    ...overrides
  })

// Synthetic signed originals; core's rotation suite verifies HPKE and authority.
function stagedGroup() {
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.alloc(32, 17)
    ]),
    format: 'der',
    type: 'pkcs8'
  })
  const signer = new Uint8Array(
    createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32)
  )
  const genesis = '11'.repeat(32),
    commitment = '44'.repeat(32)
  const body = [
    new Uint8Array(32).fill(2),
    signer,
    [7, 1, new Uint8Array(32).fill(0x44), new Uint8Array(72).fill(5)]
  ]
  const record = Result.getOrThrow(encodeCbor([body, new Uint8Array(3405).fill(9)]))
  const aad = Result.getOrThrow(encodeCbor([new Uint8Array(32).fill(0x11), 1, signer, signer]))
  const envelope = Buffer.concat([aad, Buffer.alloc(1168, 6)])
  const frame = new Uint8Array(
    Buffer.concat([
      envelope,
      sign(null, Buffer.concat([Buffer.from('lody-e2ee/epoch-env/v2\0'), envelope]), privateKey)
    ])
  )
  return {
    genesis,
    epoch: 1,
    commitment,
    recordHash: Buffer.from(hashRecordBytes(record).toBytes()).toString('hex'),
    record,
    envelopes: [{ recipient: Buffer.from(signer).toString('hex'), frame }]
  }
}

void test('staging owns originals across lost acknowledgements and paged cleanup, then recovers on the next call', async () => {
  const group = stagedGroup(),
    expected = encodeEpochStagedGroup(group)
  const credential = { ...access }
  let stored = null,
    stageLost = true,
    deletePending = true
  const deletes = []
  const fetch = async (_url, init) => {
    const {
      path,
      args: [args]
    } = JSON.parse(init.body)
    assert.equal(args.credential, access.credential)
    assert.equal(args.workspaceId, access.workspaceId)
    assert.equal('proof' in args, false)
    switch (path) {
      case 'e2eeEpochStaging:stageGroup':
        assert.deepEqual(args.group, expected)
        stored = args.group
        if (stageLost) {
          stageLost = false
          throw new Error('synthetic lost ack')
        }
        return response({ ok: true })
      case 'e2eeEpochStaging:readGroup':
        return response(stored)
      case 'e2eeEpochStaging:deleteGroup':
        deletes.push(args)
        if (deletePending) {
          deletePending = false
          return response({ ok: true, done: false })
        }
        stored = null
        return response({ ok: true, done: true })
      default:
        throw new Error(`unexpected endpoint ${path}`)
    }
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const staging = (yield* build(fetch)).staging(credential)
        const stage = staging.stageGroup(group)
        credential.credential = 'replaced'
        group.record.fill(0)
        group.envelopes[0].frame.fill(0)
        assert.equal((yield* Effect.result(stage)).failure.reason, 'unavailable')
        assert.deepEqual(encodeEpochStagedGroup(yield* staging.readGroup(expected)), expected)
        yield* stage
        const occupied = { epoch: 1, commitment: '55'.repeat(32) }
        const cleanup = staging.deleteGroup(expected, occupied)
        occupied.commitment = '66'.repeat(32)
        assert.equal((yield* Effect.result(cleanup)).failure.reason, 'unavailable')
        assert.equal(deletes.length, 1)
        assert.deepEqual(encodeEpochStagedGroup(yield* staging.readGroup(expected)), expected)
        yield* cleanup
        assert.deepEqual(deletes[0], deletes[1])
        assert.equal(yield* staging.readGroup(expected), null)
      })
    )
  )
})

void test('staging rejects another locator and malformed groups without poisoning later reads', async () => {
  const group = stagedGroup(),
    dto = encodeEpochStagedGroup(group)
  let reply = { ...dto, genesis: '99'.repeat(32) }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const staging = (yield* build(async () => response(reply))).staging(access)
        const read = staging.readGroup(dto)
        assert.equal((yield* Effect.result(read)).failure.reason, 'invalid-response')
        reply = { ...dto, recordHash: '00'.repeat(32) }
        assert.equal((yield* Effect.result(read)).failure.reason, 'invalid-response')
        reply = dto
        assert.deepEqual(encodeEpochStagedGroup(yield* read), dto)
        assert.equal(
          (yield* Effect.result(
            staging.stageGroup({ ...group, envelopes: [...group.envelopes, ...group.envelopes] })
          )).failure.reason,
          'invalid-response'
        )
        assert.deepEqual(encodeEpochStagedGroup(yield* read), dto)
      })
    )
  )
})

for (const code of ['e2ee_staging_invalid', 'e2ee_staging_corrupt']) {
  void test(`staging treats ${code} as terminal and keeps the next valid call usable`, async () => {
    const group = stagedGroup(),
      dto = encodeEpochStagedGroup(group)
    let fail = true
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const staging = (yield* build(async () =>
            fail
              ? Response.json(
                  {
                    status: 'error',
                    errorMessage: 'synthetic-private-cause',
                    errorData: { code }
                  },
                  { status: 560 }
                )
              : response(dto)
          )).staging(access)
          for (const operation of [
            staging.stageGroup(group),
            staging.readGroup(dto),
            staging.deleteGroup(dto, { epoch: dto.epoch, commitment: '55'.repeat(32) })
          ]) {
            const result = yield* Effect.result(operation)
            assert.equal(result._tag, 'Failure')
            assert.equal(result.failure.reason, 'invalid-response')
            assert.equal(JSON.stringify(result.failure).includes('synthetic-private-cause'), false)
          }
          fail = false
          assert.deepEqual(encodeEpochStagedGroup(yield* staging.readGroup(dto)), dto)
        })
      )
    )
  })
}

void test('sharing heads ask for an inlined original and stop asking a backend that refuses the field', async () => {
  const scope = {
    workspaceId: 'workspace',
    genesisHash: '11'.repeat(32),
    machineId: 'machine',
    ownerMembershipId: '22'.repeat(16),
    generation: '33'.repeat(32)
  }
  const head = { ...scope, status: 'active', revision: 1, digest: '44'.repeat(32) }
  for (const deployed of [true, false]) {
    const sent = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async (_url, init) => {
            const args = JSON.parse(init.body).args[0]
            sent.push(args.includeVersion ?? null)
            if (args.includeVersion && !deployed)
              return new Response(
                'ArgumentValidationError: Object contains extra field `includeVersion` that is not in the validator.',
                { status: 400 }
              )
            return response(head)
          })
          const sharing = client.machineSharing()
          for (let i = 0; i < 2; i++)
            assert.deepEqual(
              yield* sharing.readHead({ ...scope, credential: access.credential }),
              head
            )
        })
      )
    )
    // An older backend costs one refused request per client, then plain reads.
    assert.deepEqual(sent, deployed ? [true, true] : [true, null, null])
  }
})

void test('staging cancellation rejects a late response and isolates other workspaces', async () => {
  const dto = encodeEpochStagedGroup(stagedGroup())
  const entered = Promise.withResolvers(),
    late = Promise.withResolvers()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async (_url, init) => {
          const args = JSON.parse(init.body).args[0]
          if (args.workspaceId !== access.workspaceId) return response(dto)
          entered.resolve()
          return late.promise
        })
        const controller = new AbortController()
        const staging = client.staging(access, controller.signal)
        const pending = Effect.runPromise(Effect.result(staging.readGroup(dto)))
        yield* Effect.promise(() => entered.promise)
        controller.abort()
        late.resolve(response(dto))
        assert.equal((yield* Effect.promise(() => pending)).failure.reason, 'unavailable')
        assert.deepEqual(
          encodeEpochStagedGroup(
            yield* client.staging({ ...access, workspaceId: 'other' }).readGroup(dto)
          ),
          dto
        )
        assert.equal((yield* Effect.result(staging.readGroup(dto))).failure.reason, 'unavailable')
      })
    )
  )
})

void test('uses only explicit E2EE endpoints and preserves immutable frame/report/append bytes', async () => {
  const originals = new Map()
  let report = null
  let repaired = null
  let append = null
  const fetch = async (_url, init) => {
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer synthetic-auth-jwt')
    const {
      path,
      args: [args]
    } = JSON.parse(init.body)
    assert.equal(args.workspaceId, access.workspaceId)
    if (path.startsWith('e2eeMailbox:')) assert.equal(args.credential, access.credential)
    switch (path) {
      case 'e2eeMailbox:put':
        originals.set(args.id, args.frameHex)
        return response(null)
      case 'e2eeMailbox:read':
        return response(originals.get(args.id) ?? null)
      case 'e2eeMailbox:fetch':
        return response({
          items: [...originals.values()].map((frameHex) => ({ sender, frameHex })),
          next: null
        })
      case 'e2eeMailbox:status':
        return response({ ...target, revision: 2, status: 'EnvelopeStored' })
      case 'e2eeMailbox:report':
        report = args
        return response(null)
      case 'e2eeMailbox:repair':
        repaired = args
        return response(null)
      case 'e2eeWorkspaces:appendRecord':
        append = args
        return response({ status: 'committed', recordHash: '44'.repeat(32) })
      case 'e2eeWorkspaces:history':
        return response({
          workspaceId: 'workspace',
          genesisHash: target.genesis,
          checkpoint: { headHash: target.genesis, length: 1 },
          startIndex: 1,
          recordsHex: [],
          position: 'p1:workspace:1:original',
          nextCursor: null
        })
      case 'e2eeContent:contentStreamsToken':
        return response({
          token: 'synthetic-content',
          bucketId: 'e2ee',
          gatewayBaseUrl: 'https://synthetic.invalid',
          routeCandidates: ['tokyo'],
          expiresIn: 900,
          expiresAt: 900_000
        })
      default:
        throw new Error(`Unapproved endpoint ${path}`)
    }
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(fetch)
        const mailbox = client.mailbox(access)
        const input = new Uint8Array([1, 2, 3, 255])
        const store = mailbox.put('delivery-id', input)
        input.fill(0)
        yield* store
        assert.deepEqual(yield* mailbox.read('delivery-id'), new Uint8Array([1, 2, 3, 255]))
        assert.equal(yield* mailbox.read('missing'), null)
        assert.deepEqual((yield* mailbox.fetch(0, null, 100)).items, [
          { sender, frame: new Uint8Array([1, 2, 3, 255]) }
        ])
        assert.deepEqual(yield* mailbox.status(target), {
          ...target,
          revision: 2,
          status: 'EnvelopeStored'
        })
        yield* mailbox.report(new Uint8Array([4, 5]), new Uint8Array([6, 7]))
        assert.deepEqual(report, { ...access, reportHex: '0405', publicationHex: '0607' })
        yield* mailbox.repair(target, 'repair-id', '55'.repeat(32))
        assert.deepEqual(repaired, {
          ...access,
          slot: target,
          id: 'repair-id',
          rejectedDigest: '55'.repeat(32)
        })
        const request = {
          workspaceId: 'workspace',
          requestId: 'stable-request',
          recordHex: 'aabb',
          credentialHash: '66'.repeat(32)
        }
        const pending = client.appendRecord(request)
        request.recordHex = 'ffff'
        assert.equal((yield* pending).status, 'committed')
        assert.equal(append.recordHex, 'aabb')
        assert.equal(
          (yield* client.history({ workspaceId: 'workspace', after: 'original' })).position,
          'p1:workspace:1:original'
        )
        const grant = yield* client.contentStreamsToken(access)
        assert.equal(grant.bucketId, 'e2ee')
        // The server route switch reaches the renderer's Streams token provider.
        assert.deepEqual(grant.routeCandidates, ['tokyo'])
      })
    )
  )
})

void test('a lost mutation acknowledgement preserves exact retry bytes and does not fence the next request', async () => {
  let original = null
  let loseAck = true
  const fetch = async (_url, init) => {
    const {
      args: [args]
    } = JSON.parse(init.body)
    if (original !== null && args.frameHex !== original)
      return Response.json(
        {
          status: 'error',
          errorMessage: 'synthetic-private-cause',
          errorData: { code: 'e2ee_mailbox_conflict' }
        },
        { status: 560 }
      )
    original = args.frameHex
    if (loseAck) {
      loseAck = false
      throw new Error('synthetic-private-cause')
    }
    return response(null)
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const mailbox = (yield* build(fetch)).mailbox(access)
        const failed = yield* Effect.result(mailbox.put('same-id', new Uint8Array([1, 2])))
        assert.ok(Result.isFailure(failed))
        assert.equal(failed.failure.reason, 'unavailable')
        assert.equal(JSON.stringify(failed.failure).includes('synthetic-private-cause'), false)
        yield* mailbox.put('same-id', new Uint8Array([1, 2]))
        assert.equal(original, '0102')
        const conflicting = yield* Effect.result(mailbox.put('same-id', new Uint8Array([3])))
        assert.equal(conflicting.failure.reason, 'conflict')
      })
    )
  )
})

void test('rejects malformed response bytes and a status for a different slot', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async (_url, init) => {
          const { path } = JSON.parse(init.body)
          return response(
            path.endsWith(':read')
              ? '0ff'
              : { ...target, recipient: '77'.repeat(32), revision: 0, status: 'NeedsEnvelope' }
          )
        })
        const mailbox = client.mailbox(access)
        assert.equal((yield* Effect.result(mailbox.read('id'))).failure.reason, 'invalid-response')
        assert.equal(
          (yield* Effect.result(mailbox.status(target))).failure.reason,
          'invalid-response'
        )
      })
    )
  )
})

void test('closing aborts active HTTP and refuses later requests while late auth never starts HTTP', async () => {
  const started = Promise.withResolvers()
  let aborted = false
  const scope = await Effect.runPromise(Scope.make())
  const client = await Effect.runPromise(
    build(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          started.resolve()
          init.signal.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(new Error('aborted-secret'))
            },
            { once: true }
          )
        })
    ).pipe(Scope.provide(scope))
  )
  const request = Effect.runPromise(Effect.result(client.mailbox(access).status(target)))
  await started.promise
  await Effect.runPromise(Scope.close(scope, Exit.void))
  assert.equal((await request).failure.reason, 'unavailable')
  assert.equal(aborted, true)
  assert.equal(
    (await Effect.runPromise(Effect.result(client.mailbox(access).status(target)))).failure.reason,
    'unavailable'
  )

  const authStarted = Promise.withResolvers(),
    auth = Promise.withResolvers()
  const secondScope = await Effect.runPromise(Scope.make())
  const late = await Effect.runPromise(
    build(
      () => {
        throw new Error('closed owner must never send HTTP')
      },
      {
        convexToken: () => {
          authStarted.resolve()
          return auth.promise
        }
      }
    ).pipe(Scope.provide(secondScope))
  )
  const waiting = Effect.runPromise(Effect.result(late.mailbox(access).status(target)))
  await authStarted.promise
  await Effect.runPromise(Scope.close(secondScope, Exit.void))
  auth.resolve({ data: { token: 'late-token' } })
  assert.equal((await waiting).failure.reason, 'unavailable')
})

void test('a request deadline aborts HTTP without making later calls unavailable', async () => {
  const started = Promise.withResolvers()
  let stalled = true,
    aborted = false
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async (_url, init) => {
          if (!stalled) return response({ ...target, revision: 0, status: 'NeedsEnvelope' })
          return new Promise((_resolve, reject) => {
            started.resolve()
            init.signal.addEventListener(
              'abort',
              () => {
                aborted = true
                reject(new Error('aborted'))
              },
              { once: true }
            )
          })
        })
        const waiting = yield* Effect.forkChild(
          Effect.result(client.mailbox(access).status(target))
        )
        yield* Effect.promise(() => started.promise)
        yield* TestClock.adjust('30 seconds')
        assert.equal((yield* Fiber.join(waiting)).failure.reason, 'unavailable')
        assert.equal(aborted, true)
        stalled = false
        assert.equal((yield* client.mailbox(access).status(target)).status, 'NeedsEnvelope')
      })
    ).pipe(Effect.provide(TestClock.layer()))
  )
})

void test('local composition never obtains a token or opens cloud HTTP', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.result(
        build(
          () => {
            throw new Error('local cloud HTTP')
          },
          {
            platformKind: 'local',
            convexToken: () => {
              throw new Error('local cloud auth')
            }
          }
        )
      )
    )
  )
  assert.ok(Result.isFailure(result))
  assert.equal(result.failure.reason, 'unauthorized')
})

void test('closing one workspace aborts its mailbox without retiring another workspace client', async () => {
  const entered = Promise.withResolvers()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async (_url, init) => {
          const input = JSON.parse(init.body).args[0]
          if (input.workspaceId === 'workspace')
            return new Promise((_resolve, reject) => {
              entered.resolve()
              init.signal.addEventListener(
                'abort',
                () => reject(new Error('synthetic aborted request')),
                { once: true }
              )
            })
          return response({ ...target, revision: 0, status: 'NeedsEnvelope' })
        })
        const workspace = new AbortController()
        const held = Effect.runPromise(
          Effect.result(client.mailbox(access, workspace.signal).status(target))
        )
        yield* Effect.promise(() => entered.promise)
        workspace.abort()
        assert.equal((yield* Effect.promise(() => held)).failure.reason, 'unavailable')
        assert.equal(
          (yield* client.mailbox({ ...access, workspaceId: 'another-workspace' }).status(target))
            .status,
          'NeedsEnvelope'
        )
      })
    )
  )
})

void test('personal join keeps exact originals across lost acknowledgements and accepts the supported invitation size', async () => {
  const join = {
    workspaceId: 'workspace',
    pairingSessionId: 'aa'.repeat(16),
    genesisHash: target.genesis,
    signingPublicKey: sender,
    credentialHash: 'bb'.repeat(32),
    requestHex: 'aabb'
  }
  const session = { ...join, accountId: 'account', status: 'pending' }
  let saved = null
  let loseAck = true
  const invitationHex = 'ab'.repeat(3 * 1024 * 1024)
  const fetch = async (_url, init) => {
    const {
      path,
      args: [args]
    } = JSON.parse(init.body)
    if (path === 'e2eeJoinMailbox:begin') {
      assert.equal(args.requestHex, 'aabb')
      if (saved) assert.deepEqual(args, saved)
      saved = args
      if (loseAck) {
        loseAck = false
        throw new Error('synthetic-private-pairing-cause')
      }
      return response(session)
    }
    if (path === 'e2eeJoinMailbox:claim')
      return response({ ...session, status: 'published', publisher: sender, invitationHex })
    throw new Error('unapproved endpoint')
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(fetch)
        const pending = client.joinBegin(join)
        join.requestHex = 'ffff'
        assert.ok(Result.isFailure(yield* Effect.result(pending)))
        assert.equal((yield* pending).requestHex, 'aabb')
        assert.equal(
          (yield* client.joinClaim({
            workspaceId: join.workspaceId,
            pairingSessionId: join.pairingSessionId
          })).invitationHex,
          invitationHex
        )
      })
    )
  )
})

void test('begin, status and the approver read accept a v2 pairing request at its schema maximum', async () => {
  const request = {
    version: 1,
    workspaceId: 'w'.repeat(128),
    genesisHash: '11'.repeat(32),
    genesisRecordHex: 'ab'.repeat(8192),
    endorser: '22'.repeat(32),
    membershipId: '33'.repeat(16),
    pairingSessionId: 'aa'.repeat(16),
    deviceId: '44'.repeat(32),
    signingPublicKey: sender,
    encryptionPublicKey: '55'.repeat(1216),
    credentialHash: 'bb'.repeat(32),
    possessionEvidence: 'cd'.repeat(16384),
    bindingSignature: '66'.repeat(96),
    protection: 'os-keystore'
  }
  const requestHex = Buffer.from(JSON.stringify(request)).toString('hex')
  assert.deepEqual(decodePersonalRequest(requestHex), request)
  assert.ok(requestHex.length > 104_000 && requestHex.length <= 131_072)
  const session = {
    workspaceId: 'workspace',
    accountId: 'account',
    pairingSessionId: request.pairingSessionId,
    genesisHash: target.genesis,
    signingPublicKey: sender,
    credentialHash: request.credentialHash,
    requestHex,
    status: 'pending'
  }
  const fetch = async (_url, init) => {
    const { path } = JSON.parse(init.body)
    if (
      path === 'e2eeJoinMailbox:begin' ||
      path === 'e2eeJoinMailbox:status' ||
      path === 'e2eeJoinMailbox:readRequest'
    )
      return response(session)
    throw new Error('unapproved endpoint')
  }
  const { requestHex: _, accountId: __, status: ___, ...ids } = session
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(fetch)
        assert.equal((yield* client.joinBegin({ ...ids, requestHex })).requestHex, requestHex)
        const sessionIds = { workspaceId: ids.workspaceId, pairingSessionId: ids.pairingSessionId }
        assert.equal((yield* client.joinStatus(sessionIds)).requestHex, requestHex)
        assert.equal(
          (yield* client.joinReadRequest({ ...access, pairingSessionId: ids.pairingSessionId }))
            .requestHex,
          requestHex
        )
      })
    )
  )
})

void test('management ledger transport preserves the original record and refuses a mismatched observed CAS checkpoint', async () => {
  const group = stagedGroup(),
    original = Buffer.from(group.record).toString('hex')
  let stored = null
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async (_url, init) => {
          const {
            path,
            args: [args]
          } = JSON.parse(init.body)
          if (path === 'e2eeWorkspaces:history')
            return response({
              workspaceId: access.workspaceId,
              genesisHash: group.genesis,
              checkpoint: { length: 1, headHash: '02'.repeat(32) },
              startIndex: 0,
              recordsHex: ['01'],
              position: 'synthetic-source-position',
              nextCursor: null
            })
          assert.equal(path, 'e2eeWorkspaces:appendRecord')
          assert.equal(args.recordHex, original)
          assert.equal(args.requestId, group.recordHash)
          stored = args.recordHex
          return response({ status: 'committed', recordHash: group.recordHash })
        })
        const anchor = Result.getOrThrow(Bytes.genesisHash(Buffer.from(group.genesis, 'hex')))
        const log = client.ledgerLog(access.workspaceId)
        const read = yield* log.read(anchor)
        const refused = yield* Effect.result(
          log.appendCas(anchor, { ...read.checkpoint, length: 2 }, group.record)
        )
        assert.equal(Result.isFailure(refused), true)
        assert.equal(stored, null)
        const mutable = group.record.slice()
        const append = log.appendCas(anchor, read.checkpoint, mutable)
        mutable.fill(0)
        yield* append
        assert.equal(stored, original)
      })
    )
  )
})

void test('management ledger transport reuses the cached position for delta reads', async () => {
  const group = stagedGroup()
  const historyCalls = []
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async (_url, init) => {
          const {
            path,
            args: [args]
          } = JSON.parse(init.body)
          assert.equal(path, 'e2eeWorkspaces:history')
          historyCalls.push(args)
          if (args.after === 'p1:w:1:first') {
            return response({
              workspaceId: access.workspaceId,
              genesisHash: group.genesis,
              checkpoint: { length: 2, headHash: '03'.repeat(32) },
              startIndex: 1,
              recordsHex: ['02'],
              position: 'p1:w:2:second',
              nextCursor: null
            })
          }
          return response({
            workspaceId: access.workspaceId,
            genesisHash: group.genesis,
            checkpoint: { length: 1, headHash: '02'.repeat(32) },
            startIndex: 0,
            recordsHex: ['01'],
            position: 'p1:w:1:first',
            nextCursor: null
          })
        })
        const anchor = Result.getOrThrow(Bytes.genesisHash(Buffer.from(group.genesis, 'hex')))
        const log = client.ledgerLog(access.workspaceId)
        const first = yield* log.read(anchor)
        assert.equal(first.records.length, 1)
        const second = yield* log.read(anchor)
        assert.equal(second.records.length, 2)
        assert.deepEqual(
          second.records.map((r) => Buffer.from(r).toString('hex')),
          ['01', '02']
        )
        assert.deepEqual(historyCalls, [
          { workspaceId: access.workspaceId, fromIndex: 0, limit: 129 },
          { workspaceId: access.workspaceId, after: 'p1:w:1:first', limit: 129 }
        ])
      })
    )
  )
})

void test('5D-1: management ledger transport pages past 256 pages sending cursor only on continuations', async () => {
  const group = stagedGroup()
  const historyCalls = []
  const totalPages = 260
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async (_url, init) => {
          const {
            path,
            args: [args]
          } = JSON.parse(init.body)
          assert.equal(path, 'e2eeWorkspaces:history')
          historyCalls.push(args)
          const index = args.cursor ? Number(args.cursor) : args.fromIndex
          const next = index + 1
          return response({
            workspaceId: access.workspaceId,
            genesisHash: group.genesis,
            checkpoint: { length: totalPages, headHash: '04'.repeat(32) },
            startIndex: index,
            recordsHex: ['01'],
            position: `p1:w:${next}:pos`,
            nextCursor: next < totalPages ? String(next) : null
          })
        })
        const anchor = Result.getOrThrow(Bytes.genesisHash(Buffer.from(group.genesis, 'hex')))
        const log = client.ledgerLog(access.workspaceId)
        const result = yield* log.read(anchor)
        assert.equal(result.records.length, totalPages)
        assert.equal(historyCalls.length, totalPages)
        assert.deepEqual(historyCalls[0], {
          workspaceId: access.workspaceId,
          fromIndex: 0,
          limit: 129
        })
        assert.deepEqual(historyCalls[1], { workspaceId: access.workspaceId, cursor: '1' })
        assert.deepEqual(historyCalls[259], { workspaceId: access.workspaceId, cursor: '259' })
      })
    )
  )
})

void test('member submit and review require the full relay request even when the applicant only needs progress', async () => {
  const offer = {
    version: 2,
    workspaceId: access.workspaceId,
    genesisHash: '11'.repeat(32),
    genesisRecordHex: 'abcd',
    endorser: '22'.repeat(32),
    token: '33'.repeat(32),
    mode: 'email',
    expiresAt: 9_000_000_000_000,
    checkpointPosition: 0,
    checkpointHash: '11'.repeat(32),
    signature: '44'.repeat(3405)
  }
  const reply = {
    id: 'synthetic-request',
    workspaceId: access.workspaceId,
    accountId: 'synthetic-account',
    keyPackageHex: 'abcd',
    signingPublicKey: '55'.repeat(32),
    requestId: '66'.repeat(16),
    source: 'email',
    state: 'pending',
    expiresAt: 9_000_000_000_000,
    offer
  }
  const submit = (client) =>
    client.memberSubmit({ token: offer.token, keyPackageHex: reply.keyPackageHex })
  const read = (client) => client.memberRead({ ...access, requestId: reply.requestId })
  const { accountId, workspaceId, requestId, state } = reply
  for (const operation of [submit, read]) {
    const run = (value) =>
      Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(
            build(async () => response(value)),
            operation
          )
        )
      )
    assert.deepEqual(await run(reply), reply)
    await assert.rejects(
      run({ accountId, workspaceId, requestId, state }),
      (error) => error.reason === 'invalid-response'
    )
  }
})

void test('the member list stays usable when it holds an unsigned or unreadable invitation', async () => {
  const offer = {
    version: 2,
    workspaceId: access.workspaceId,
    genesisHash: '11'.repeat(32),
    genesisRecordHex: 'abcd',
    endorser: '22'.repeat(32),
    token: '33'.repeat(32),
    mode: 'email',
    expiresAt: 9_000_000_000_000,
    checkpointPosition: 0,
    checkpointHash: '11'.repeat(32)
  }
  const legacy = { ...offer, token: '34'.repeat(32) }
  const item = {
    id: 'synthetic-request',
    workspaceId: access.workspaceId,
    accountId: 'synthetic-account',
    keyPackageHex: 'abcd',
    signingPublicKey: '55'.repeat(32),
    requestId: '66'.repeat(16),
    source: 'email',
    state: 'pending',
    expiresAt: 9_000_000_000_000,
    offer: { ...offer, signature: '44'.repeat(64) },
    applicantName: 'Riley',
    applicantEmail: 'r@example.test'
  }
  const pending = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        build(async () =>
          response({
            invitations: [offer, legacy, { token: 'not-an-offer' }],
            unsignedInvitations: [{ token: legacy.token, email: 'legacy@synthetic.test' }],
            items: [item],
            hasMore: false,
            seatPreview: { status: 'not_billed', reason: 'free' }
          })
        ),
        (client) => client.memberPending(access)
      )
    )
  )
  // The applicant stays approvable, the unsigned invitation stays revocable by token and is
  // marked for re-sending, and only the unreadable entry is left out.
  assert.deepEqual(
    pending.items.map((row) => row.requestId),
    [item.requestId]
  )
  assert.deepEqual(pending.invitations, [
    offer,
    { ...legacy, needsReissue: true, email: 'legacy@synthetic.test' }
  ])
})

for (const paymentAction of ['method_required', 'payment_required', 'refresh']) {
  void test(`member approval preserves ${paymentAction} and its cost details for payment recovery`, async () => {
    const seatPreview = {
      status: 'billed',
      interval: 'month',
      unitAmount: 1000,
      proratedAmount: 500,
      currentPeriodEnd: null,
      seatCount: 1,
      nextSeatCount: 2,
      nextRenewalAmount: 2000,
      currency: 'usd',
      paymentAction,
      addedSeats: 1,
      invoiceAt: null
    }
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          build(async () => response({ invitations: [], items: [], hasMore: false, seatPreview })),
          (client) => client.memberPending(access)
        )
      )
    )
    assert.deepEqual(result.seatPreview, seatPreview)
  })
}

for (const invalid of [
  { paymentAction: 'unknown' },
  { addedSeats: 'one' },
  { invoiceAt: 'tomorrow' }
]) {
  void test(`member approval refuses an invalid payment preview: ${JSON.stringify(invalid)}`, async () => {
    const seatPreview = {
      status: 'billed',
      interval: 'month',
      unitAmount: 1000,
      proratedAmount: 500,
      currentPeriodEnd: null,
      seatCount: 1,
      nextSeatCount: 2,
      nextRenewalAmount: 2000,
      ...invalid
    }
    await assert.rejects(
      Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(
            build(async () =>
              response({ invitations: [], items: [], hasMore: false, seatPreview })
            ),
            (client) => client.memberPending(access)
          )
        )
      ),
      (error) => error.reason === 'invalid-response'
    )
  })
}

void test('an invitation refused for a still-waiting applicant keeps its code for the administrator', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        build(async () =>
          Response.json(
            {
              status: 'error',
              errorMessage: 'synthetic-private-cause',
              errorData: { code: 'e2ee_member_invitation_request_pending' }
            },
            { status: 560 }
          )
        ),
        (client) =>
          Effect.result(
            client.memberCreateInvitation({
              ...access,
              offer: { version: 1 },
              email: 'legacy@synthetic.test'
            })
          )
      )
    )
  )
  assert.equal(result._tag, 'Failure')
  assert.equal(result.failure.code, 'e2ee_member_invitation_request_pending')
  assert.equal(JSON.stringify(result.failure).includes('synthetic-private-cause'), false)
})

void test('only exact authenticated member removal or device revocation carries a terminal signal', async () => {
  for (const code of ['e2ee_member_removed', 'e2ee_device_revoked', 'unauthorized']) {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async () =>
            Response.json(
              { status: 'error', errorMessage: 'synthetic-private-cause', errorData: { code } },
              { status: 560 }
            )
          )
          for (const operation of [
            client.contentStreamsToken(access),
            client.memberPending(access),
            client.memberRead({ ...access, requestId: '11'.repeat(16) }),
            client.memberReject({ ...access, requestId: '11'.repeat(16) }),
            client.memberRevoke({ ...access, token: '22'.repeat(32) })
          ]) {
            const result = yield* Effect.result(operation)
            assert.equal(result._tag, 'Failure')
            assert.equal(
              result.failure instanceof E2eeMemberRemovedError,
              code === 'e2ee_member_removed'
            )
            assert.equal(
              result.failure instanceof E2eeDeviceRevokedError,
              code === 'e2ee_device_revoked'
            )
            assert.equal(JSON.stringify(result.failure).includes('synthetic-private-cause'), false)
          }
        })
      )
    )
  }
})

void test('a removed device learns its loss from the content grant action reported over HTTP 200', async () => {
  // Convex streams action failures as an HTTP 200 error envelope; a real packaged
  // run refused a removed member's content grant exactly so. Without the typed loss
  // the device keeps its accepted join and every new invitation fails as conflict.
  for (const code of ['e2ee_member_removed', 'e2ee_device_revoked', 'unauthorized']) {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async () =>
            Response.json(
              { status: 'error', errorMessage: 'synthetic-private-cause', errorData: { code } },
              { status: 200 }
            )
          )
          const grant = yield* Effect.result(client.contentStreamsToken(access))
          assert.equal(grant._tag, 'Failure')
          assert.equal(
            grant.failure instanceof E2eeMemberRemovedError,
            code === 'e2ee_member_removed'
          )
          assert.equal(
            grant.failure instanceof E2eeDeviceRevokedError,
            code === 'e2ee_device_revoked'
          )
          assert.equal(JSON.stringify(grant.failure).includes('synthetic-private-cause'), false)
          // Other credential-bound endpoints keep requiring Convex's 560 status.
          for (const operation of [
            client.memberPending(access),
            client.memberRead({ ...access, requestId: '11'.repeat(16) })
          ]) {
            const result = yield* Effect.result(operation)
            assert.equal(result._tag, 'Failure')
            assert.equal(result.failure instanceof E2eeMemberRemovedError, false)
            assert.equal(result.failure instanceof E2eeDeviceRevokedError, false)
          }
        })
      )
    )
  }
})

void test('access loss authority belongs to a credential response, never an exception or unrelated endpoint', async () => {
  for (const code of ['e2ee_member_removed', 'e2ee_device_revoked']) {
    const terminal =
      code === 'e2ee_member_removed' ? new E2eeMemberRemovedError() : new E2eeDeviceRevokedError()
    for (const thrown of [{ data: { code } }, terminal]) {
      for (const phase of ['jwt', 'fetch', 'json']) {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const client = yield* build(
                async () => {
                  if (phase === 'fetch') throw thrown
                  const reply = Response.json(
                    { status: 'error', errorMessage: 'synthetic', errorData: { code } },
                    { status: 560 }
                  )
                  reply.json = async () => {
                    throw thrown
                  }
                  return reply
                },
                {
                  convexToken: async () => {
                    if (phase === 'jwt') throw thrown
                    return token()
                  }
                }
              )
              const result = yield* Effect.result(client.contentStreamsToken(access))
              assert.equal(result._tag, 'Failure')
              assert.equal(result.failure instanceof E2eeMemberRemovedError, false, phase)
              assert.equal(result.failure instanceof E2eeDeviceRevokedError, false, phase)
            })
          )
        )
      }
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async () =>
            Response.json(
              {
                status: 'error',
                errorMessage: 'synthetic',
                errorData: { code }
              },
              { status: 560 }
            )
          )
          const result = yield* Effect.result(client.history({ workspaceId: access.workspaceId }))
          assert.equal(result._tag, 'Failure')
          assert.equal(result.failure instanceof E2eeMemberRemovedError, false)
          assert.equal(result.failure instanceof E2eeDeviceRevokedError, false)
        })
      )
    )
  }
})

// The relay refuses every call while the deployment has account pairing switched
// off, and new requests past the hourly limit. The new device must be able to say
// which, instead of a generic failure.
for (const [serverCode, code] of [
  ['e2ee_account_pairing_disabled', 'pairing-unavailable'],
  ['e2ee_account_pairing_rate_limited', 'pairing-rate-limited']
])
  void test(`account pairing relay keeps ${serverCode} as ${code}`, async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async () =>
            Response.json(
              {
                status: 'error',
                errorMessage: 'synthetic-private-cause',
                errorData: { code: serverCode }
              },
              { status: 560 }
            )
          )
          const lookupId = '11'.repeat(16)
          for (const operation of [
            client.pairingSubmit({
              lookupId,
              requestHex: '00',
              requestTagHex: '22'.repeat(32),
              direction: 'requester-shows',
              deviceName: 'Synthetic desktop',
              expiresAt: 1,
              workspaces: []
            }),
            client.pairingRead({ lookupId }),
            client.pairingClaim({ lookupId }),
            client.pairingDecline({ requestId: 'request-1' }),
            client.pairingPublish({
              lookupId,
              approvalHex: '00',
              approvalTagHex: '22'.repeat(32),
              invitations: []
            })
          ]) {
            const result = yield* Effect.result(operation)
            assert.equal(result._tag, 'Failure')
            assert.equal(result.failure.code, code)
            assert.equal(JSON.stringify(result.failure).includes('synthetic-private-cause'), false)
          }
        })
      )
    )
  })

void test("an approver's code the service already holds is reported as used", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(async () =>
          Response.json(
            {
              status: 'error',
              errorMessage: 'synthetic',
              errorData: { code: 'e2ee_account_pairing_conflict' }
            },
            { status: 560 }
          )
        )
        for (const [direction, code] of [
          ['approver-shows', 'pairing-used'],
          ['requester-shows', undefined]
        ]) {
          const result = yield* Effect.result(
            client.pairingSubmit({
              lookupId: '11'.repeat(16),
              requestHex: '00',
              requestTagHex: '22'.repeat(32),
              direction,
              deviceName: 'Synthetic desktop',
              expiresAt: 1,
              workspaces: []
            })
          )
          assert.equal(result._tag, 'Failure')
          assert.equal(result.failure.code, code)
        }
      })
    )
  )
})

const jwtExpiringAt = (seconds, id) =>
  [
    Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url'),
    Buffer.from(JSON.stringify({ exp: seconds, jti: id })).toString('base64url'),
    'synthetic-signature'
  ].join('.')
void test('relay calls reuse one unexpired Convex token, renew it near expiry and after a failed call', async () => {
  let now = 1_000_000
  let minted = 0
  const seen = []
  let failNext = false
  const scope = await Effect.runPromise(Scope.make())
  const client = await Effect.runPromise(
    build(
      async (_url, init) => {
        seen.push(new Headers(init.headers).get('authorization'))
        if (failNext) {
          failNext = false
          return new Response('unauthorized', { status: 401 })
        }
        return response({ ...target, status: 'NeedsEnvelope', revision: 0 })
      },
      {
        now: () => now,
        convexToken: async () => ({
          data: { token: jwtExpiringAt(Math.floor(now / 1000) + 600, ++minted) }
        })
      }
    ).pipe(Scope.provide(scope))
  )
  const status = () => Effect.runPromise(Effect.result(client.mailbox(access).status(target)))
  for (let index = 0; index < 3; index++) assert.ok(Result.isSuccess(await status()))
  assert.equal(minted, 1)
  assert.equal(new Set(seen).size, 1)
  // Inside the renewal margin: a fresh token, never one about to expire in flight.
  now += 560_000
  await status()
  assert.equal(minted, 2)
  // A failed call may mean a rejected token: the next call mints again.
  failNext = true
  assert.ok(Result.isFailure(await status()))
  await status()
  assert.equal(minted, 3)
  await Effect.runPromise(Scope.close(scope, Exit.void))
})
void test('a call that hits the 30 s deadline drops the reused Convex token', async () => {
  let minted = 0
  let stalled = false
  const started = Promise.withResolvers()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(
          async (_url, init) => {
            if (!stalled) return response({ ...target, revision: 0, status: 'NeedsEnvelope' })
            return new Promise((_resolve, reject) => {
              started.resolve()
              init.signal.addEventListener('abort', () => reject(new Error('aborted')), {
                once: true
              })
            })
          },
          {
            now: () => 1_000_000,
            convexToken: async () => ({ data: { token: jwtExpiringAt(1_000 + 600, ++minted) } })
          }
        )
        yield* client.mailbox(access).status(target)
        assert.equal(minted, 1)
        stalled = true
        const waiting = yield* Effect.forkChild(
          Effect.result(client.mailbox(access).status(target))
        )
        yield* Effect.promise(() => started.promise)
        yield* TestClock.adjust('30 seconds')
        assert.equal((yield* Fiber.join(waiting)).failure.reason, 'unavailable')
        // The stalled call may have been a rejected token: the next call mints anew.
        stalled = false
        yield* client.mailbox(access).status(target)
        assert.equal(minted, 2)
      })
    ).pipe(Effect.provide(TestClock.layer()))
  )
})

for (const mode of ['conflict', 'empty', 'misbound', 'paged']) {
  void test(`post-CAS ledger suffix handles ${mode} reply hints and ingests each page`, async () => {
    const group = stagedGroup()
    const base = { head: Result.getOrThrow(Bytes.recordHash(Buffer.alloc(32, 2))), length: 1 }
    const anchor = Result.getOrThrow(Bytes.genesisHash(Buffer.from(group.genesis, 'hex')))
    const suffix = {
      workspaceId: access.workspaceId,
      genesisHash: group.genesis,
      checkpoint: { headHash: group.recordHash, length: 2 },
      startIndex: 1,
      recordsHex: [Buffer.from(group.record).toString('hex')],
      position: 'suffix-end',
      nextCursor: null
    }
    const calls = [],
      ingested = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async (_url, init) => {
            const {
              path,
              args: [args]
            } = JSON.parse(init.body)
            calls.push({ path, args })
            if (path === 'e2eeWorkspaces:appendRecord')
              return response({
                status: mode === 'conflict' ? 'conflict' : 'committed',
                recordHash: group.recordHash,
                historyPage: {
                  ...suffix,
                  ...(mode === 'empty' ? { recordsHex: [] } : {}),
                  ...(mode === 'misbound' ? { workspaceId: 'other-workspace' } : {}),
                  ...(mode === 'paged' ? { nextCursor: 'unusable-inline-cursor' } : {})
                }
              })
            assert.equal(path, 'e2eeWorkspaces:history')
            assert.equal(args.after, 'retained-prefix')
            return response(suffix)
          })
          const log = client.ledgerLog(access.workspaceId, undefined, {
            positionFor: () => Effect.succeed('retained-prefix'),
            ingest: (page) =>
              Effect.sync(() => {
                ingested.push(page)
              })
          })
          yield* log.observe(base)
          const appended = yield* Effect.result(log.appendCas(anchor, base, group.record))
          assert.equal(Result.isFailure(appended), mode === 'conflict')
          const read = yield* log.readFrom(anchor, base)
          assert.deepEqual(read.records, [group.record])
          assert.equal(read.checkpoint.length, 2)
          assert.equal(read.checkpoint.head.equals(hashRecordBytes(group.record)), true)
          assert.deepEqual(ingested, [suffix])
          assert.equal(
            calls.filter((call) => call.path === 'e2eeWorkspaces:history').length,
            mode === 'conflict' ? 0 : 1
          )
        })
      )
    )
  })
}

for (const code of [
  'workspace_transfer_active_subscription',
  'workspace_transfer_payment_required'
]) {
  void test(`retains only the transfer billing refusal code: ${code}`, async () => {
    const group = stagedGroup()
    const base = { head: Result.getOrThrow(Bytes.recordHash(Buffer.alloc(32, 2))), length: 1 }
    const anchor = Result.getOrThrow(Bytes.genesisHash(Buffer.from(group.genesis, 'hex')))
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async () =>
            Response.json(
              {
                status: 'error',
                errorMessage: 'synthetic-private-cause',
                errorData: { code, secret: 'private' }
              },
              { status: 560 }
            )
          )
          const log = client.ledgerLog(access.workspaceId)
          yield* log.observe(base)
          const result = yield* Effect.result(log.appendCas(anchor, base, group.record))
          assert.equal(result.failure?._tag, 'LedgerLogError')
          assert.equal(result.failure?.cause?.code, code)
          assert.equal(JSON.stringify(result.failure).includes('private'), false)
        })
      )
    )
  })
}

for (const [retryAt, expected] of [
  [1_800_000_000_000, { reason: 'self-service-rate-limited', retryAt: 1_800_000_000_000 }],
  ['soon', { reason: undefined, retryAt: undefined }]
]) {
  void test(`maps the ledger self-service quota refusal once, without retrying (retryAt=${retryAt})`, async () => {
    const group = stagedGroup()
    const base = { head: Result.getOrThrow(Bytes.recordHash(Buffer.alloc(32, 2))), length: 1 }
    const anchor = Result.getOrThrow(Bytes.genesisHash(Buffer.from(group.genesis, 'hex')))
    const calls = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async (_url, init) => {
            calls.push(JSON.parse(init.body).path)
            return Response.json(
              {
                status: 'error',
                errorMessage: 'synthetic-private-cause',
                errorData: { code: 'e2ee_self_service_rate_limited', retryAt }
              },
              { status: 560 }
            )
          })
          const log = client.ledgerLog(access.workspaceId)
          yield* log.observe(base)
          const appended = yield* Effect.result(log.appendCas(anchor, base, group.record))
          assert.equal(appended.failure?._tag, 'LedgerLogError')
          assert.deepEqual(
            { reason: appended.failure.reason, retryAt: appended.failure.retryAt },
            expected
          )
          assert.deepEqual(calls, ['e2eeWorkspaces:appendRecord'])
        })
      )
    )
  })
}

void test('mailbox put and epoch staging inline receipts save post-write readbacks and stop asking older backends', async () => {
  const group = stagedGroup(),
    dto = encodeEpochStagedGroup(group),
    frame = new Uint8Array([1, 2, 3, 4]),
    frameHex = Buffer.from(frame).toString('hex'),
    id = 'ab'.repeat(16)
  for (const deployed of [true, false]) {
    const calls = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async (_url, init) => {
            const {
              path,
              args: [args]
            } = JSON.parse(init.body)
            calls.push({ path, args })
            if (path === 'e2eeMailbox:put') {
              if (args.includeReceipt && !deployed)
                return new Response(
                  'ArgumentValidationError: Object contains extra field `includeReceipt` that is not in the validator.',
                  { status: 400 }
                )
              return response(
                deployed
                  ? { frameHex, slot: { ...target, revision: 0, status: 'EnvelopeStored' } }
                  : null
              )
            }
            if (path === 'e2eeMailbox:read') return response(frameHex)
            if (path === 'e2eeMailbox:status')
              return response({ ...target, revision: 0, status: 'EnvelopeStored' })
            if (path === 'e2eeEpochStaging:stageGroup') {
              if (args.includeReadback && !deployed)
                return new Response(
                  'ArgumentValidationError: Object contains extra field `includeReadback` that is not in the validator.',
                  { status: 400 }
                )
              return response(deployed ? { ok: true, group: dto } : { ok: true })
            }
            if (path === 'e2eeEpochStaging:readGroup') return response(dto)
            throw new Error(`unexpected endpoint ${path}`)
          })
          const mailbox = client.mailbox(access)
          yield* mailbox.put(id, frame)
          assert.deepEqual(yield* mailbox.read(id), frame)
          assert.deepEqual(yield* mailbox.status(target), {
            ...target,
            revision: 0,
            status: 'EnvelopeStored'
          })
          assert.deepEqual(yield* mailbox.read(id), frame)
          assert.deepEqual(yield* mailbox.status(target), {
            ...target,
            revision: 0,
            status: 'EnvelopeStored'
          })
          yield* mailbox.put(id, frame)

          yield* client.staging(access, undefined, 'round-1').stageGroup(group)
          assert.deepEqual(
            encodeEpochStagedGroup(yield* client.staging(access).readGroup(dto)),
            dto
          )
          assert.deepEqual(
            encodeEpochStagedGroup(yield* client.staging(access).readGroup(dto)),
            dto
          )
          yield* client.staging(access, undefined, 'round-1').stageGroup(group)
        })
      )
    )
    const paths = calls.map((c) => c.path)
    if (deployed) {
      assert.deepEqual(paths, [
        'e2eeMailbox:put',
        'e2eeMailbox:read',
        'e2eeMailbox:status',
        'e2eeMailbox:put',
        'e2eeEpochStaging:stageGroup',
        'e2eeEpochStaging:readGroup',
        'e2eeEpochStaging:stageGroup'
      ])
    } else {
      assert.deepEqual(
        calls.filter((c) => c.path === 'e2eeMailbox:put').map((c) => c.args.includeReceipt ?? null),
        [true, null, null]
      )
      assert.deepEqual(
        calls
          .filter((c) => c.path === 'e2eeEpochStaging:stageGroup')
          .map((c) => c.args.includeReadback ?? null),
        [true, null, null]
      )
    }
  }
})

void test('mailbox fetch inline slot primes self status cache, report invalidates it, and older backends fall back cleanly', async () => {
  const frameHex = '01020304'
  const slotStatus = { ...target, revision: 3, status: 'EnvelopeStored' }
  const afterReportStatus = { ...target, revision: 4, status: 'InstallationReported' }
  for (const deployed of [true, false]) {
    const calls = []
    let reported = false
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async (_url, init) => {
            const {
              path,
              args: [args]
            } = JSON.parse(init.body)
            calls.push({ path, args })
            if (path === 'e2eeMailbox:fetch') {
              if (args.includeSlot && !deployed)
                return new Response(
                  'ArgumentValidationError: Object contains extra field `includeSlot` that is not in the validator.',
                  { status: 400 }
                )
              return response({
                items: [{ sender, frameHex }],
                next: null,
                ...(deployed ? { slot: slotStatus } : {})
              })
            }
            if (path === 'e2eeMailbox:status') {
              return response(reported ? afterReportStatus : slotStatus)
            }
            if (path === 'e2eeMailbox:report') {
              reported = true
              return response(null)
            }
            throw new Error(`unexpected endpoint ${path}`)
          })
          const mailbox = client.mailbox(access)
          const page = yield* mailbox.fetch(target.epoch, null, 10)
          assert.equal(page.items.length, 1)
          for (let i = 0; i < 4; i++) {
            assert.deepEqual(yield* mailbox.status(target), slotStatus)
          }
          yield* mailbox.report(new Uint8Array([9, 8, 7]))
          assert.deepEqual(yield* mailbox.status(target), afterReportStatus)
          yield* mailbox.fetch(target.epoch, null, 10)
        })
      )
    )
    if (deployed) {
      assert.deepEqual(
        calls.map((c) => c.path),
        ['e2eeMailbox:fetch', 'e2eeMailbox:report', 'e2eeMailbox:status', 'e2eeMailbox:fetch']
      )
    } else {
      assert.deepEqual(
        calls.filter((c) => c.path === 'e2eeMailbox:fetch').map((c) => c.args.includeSlot ?? null),
        [true, null, null]
      )
      assert.equal(calls.filter((c) => c.path === 'e2eeMailbox:status').length, 2)
    }
  }
})

void test('concurrent mailbox status calls coalesce via batchStatus while single calls use status and fall back cleanly', async () => {
  const slotA = { genesis: '11'.repeat(32), epoch: 1, recipient: 'aa'.repeat(32) }
  const slotB = { genesis: '11'.repeat(32), epoch: 1, recipient: 'bb'.repeat(32) }
  const statusOf = (slot) => ({ ...slot, revision: 2, status: 'NeedsEnvelope' })
  for (const mode of ['batch', 'missing-fn', 'validation-error']) {
    const calls = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(async (_url, init) => {
            const {
              path,
              args: [args]
            } = JSON.parse(init.body)
            calls.push({ path, args })
            if (path === 'e2eeMailbox:batchStatus') {
              if (mode === 'missing-fn')
                return new Response(
                  'Could not find public function for ' + '"e2eeMailbox:batchStatus"',
                  { status: 400 }
                )
              if (mode === 'validation-error')
                return new Response('ArgumentValidationError: Unknown function', { status: 400 })
              return response(args.slots.map(statusOf))
            }
            if (path === 'e2eeMailbox:status') return response(statusOf(args.slot))
            throw new Error(`unexpected endpoint ${path}`)
          })
          const mailbox = client.mailbox(access)
          assert.deepEqual(yield* mailbox.status(slotA), statusOf(slotA))
          const slotC = { genesis: '11'.repeat(32), epoch: 2, recipient: 'cc'.repeat(32) }
          const slotD = { genesis: '11'.repeat(32), epoch: 2, recipient: 'dd'.repeat(32) }
          const [resC, resD] = yield* Effect.all([mailbox.status(slotC), mailbox.status(slotD)], {
            concurrency: 2
          })
          assert.deepEqual(resC, statusOf(slotC))
          assert.deepEqual(resD, statusOf(slotD))
          const slotE = { genesis: '11'.repeat(32), epoch: 3, recipient: 'ee'.repeat(32) }
          const slotF = { genesis: '11'.repeat(32), epoch: 3, recipient: 'ff'.repeat(32) }
          yield* Effect.all([mailbox.status(slotE), mailbox.status(slotF)], { concurrency: 2 })
        })
      )
    )
    if (mode === 'batch') {
      assert.deepEqual(
        calls.map((c) => c.path),
        ['e2eeMailbox:status', 'e2eeMailbox:batchStatus', 'e2eeMailbox:batchStatus']
      )
    } else {
      assert.equal(calls.filter((c) => c.path === 'e2eeMailbox:batchStatus').length, 1)
      assert.equal(calls.filter((c) => c.path === 'e2eeMailbox:status').length, 5)
    }
  }
})

void test('E2EE cloud HTTP client recovers from transient 502/503/504 gateway blips with bounded backoff without masking 401/403/409/429/500/560 or e2ee_* refusals', async () => {
  {
    const delays = []
    let minted = 0
    let attempts = 0
    const statuses = [502, 503]
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(
            async () => {
              const status = statuses[attempts]
              attempts++
              if (status !== undefined) return new Response('gateway blip', { status })
              return response({ ...target, status: 'NeedsEnvelope', revision: 0 })
            },
            {
              now: () => 1_000_000,
              convexToken: async () => ({ data: { token: jwtExpiringAt(1_000 + 600, ++minted) } }),
              retryDelay: async (ms) => {
                delays.push(ms)
              }
            }
          )
          const res = yield* client.mailbox(access).status(target)
          assert.equal(res.status, 'NeedsEnvelope')
        })
      )
    )
    assert.equal(attempts, 3)
    assert.deepEqual(delays, [100, 300])
    assert.equal(minted, 1)
  }

  {
    const delays = []
    let minted = 0
    let attempts = 0
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(
            async () => {
              attempts++
              if (attempts <= 4) return new Response('bad gateway', { status: 504 })
              return response({ ...target, status: 'NeedsEnvelope', revision: 0 })
            },
            {
              now: () => 1_000_000,
              convexToken: async () => ({ data: { token: jwtExpiringAt(1_000 + 600, ++minted) } }),
              retryDelay: async (ms) => {
                delays.push(ms)
              }
            }
          )
          const failed = yield* Effect.result(client.mailbox(access).status(target))
          assert.equal(failed._tag, 'Failure')
          assert.equal(failed.failure.reason, 'unavailable')
          assert.equal(attempts, 4)
          assert.deepEqual(delays, [100, 300, 800])
          const recovered = yield* client.mailbox(access).status(target)
          assert.equal(recovered.status, 'NeedsEnvelope')
          assert.equal(minted, 2)
        })
      )
    )
  }

  const nonRetryableCases = [
    { status: 401, body: 'unauthorized', expectedReason: 'unavailable' },
    { status: 403, body: 'forbidden', expectedReason: 'unavailable' },
    { status: 409, body: 'conflict', expectedReason: 'unavailable' },
    { status: 429, body: 'rate limited', expectedReason: 'unavailable' },
    { status: 500, body: 'internal error', expectedReason: 'unavailable' },
    {
      status: 560,
      body: JSON.stringify({
        status: 'error',
        errorMessage: 'device revoked',
        errorData: { code: 'e2ee_device_revoked' }
      }),
      expectedInstance: E2eeDeviceRevokedError
    },
    {
      status: 560,
      body: JSON.stringify({
        status: 'error',
        errorMessage: 'member removed',
        errorData: { code: 'e2ee_member_removed' }
      }),
      expectedInstance: E2eeMemberRemovedError
    },
    {
      status: 503,
      body: JSON.stringify({ code: 'e2ee_device_unauthorized' }),
      expectedReason: 'unavailable'
    }
  ]
  for (const testCase of nonRetryableCases) {
    let attempts = 0
    const delays = []
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(
            async () => {
              attempts++
              return new Response(testCase.body, { status: testCase.status })
            },
            {
              retryDelay: async (ms) => {
                delays.push(ms)
              }
            }
          )
          const failed = yield* Effect.result(client.mailbox(access).status(target))
          assert.equal(failed._tag, 'Failure')
          if (testCase.expectedInstance)
            assert.equal(failed.failure instanceof testCase.expectedInstance, true)
          else assert.equal(failed.failure.reason, testCase.expectedReason)
        })
      )
    )
    assert.equal(attempts, 1, `status ${testCase.status} must not retry`)
    assert.deepEqual(delays, [])
  }

  {
    let attempts = 0
    const controller = new AbortController()
    const inDelay = Promise.withResolvers()
    let abortedInDelay = false
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* build(
            async () => {
              attempts++
              return new Response('unavailable', { status: 503 })
            },
            {
              retryDelay: (_ms, signal) => {
                inDelay.resolve()
                return new Promise((_resolve, reject) => {
                  signal.addEventListener(
                    'abort',
                    () => {
                      abortedInDelay = true
                      reject(new Error('aborted'))
                    },
                    { once: true }
                  )
                })
              }
            }
          )
          const fiber = yield* Effect.forkChild(
            Effect.result(client.mailbox(access, controller.signal).status(target))
          )
          yield* Effect.promise(() => inDelay.promise)
          controller.abort()
          const result = yield* Fiber.join(fiber)
          assert.equal(abortedInDelay, true)
          assert.equal(result._tag, 'Failure')
          assert.equal(result.failure.reason, 'unavailable')
        })
      )
    )
    assert.equal(attempts, 1)
  }
})

void test('only an explicit recovery-disabled response reports disabled; transport and other business failures stay unavailable', async () => {
  for (const code of ['e2ee_recovery_vault_disabled', 'e2ee_recovery_vault_retired', null]) {
    const client = build(async () => {
      if (code === null) throw new TypeError('Synthetic offline transport')
      return Response.json({
        status: 'error',
        errorMessage: 'Synthetic refusal',
        errorData: { code }
      })
    })
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const cloud = yield* client
          const result = yield* Effect.result(cloud.recoveryVaultReplacement().state())
          assert.equal(Result.isFailure(result), true)
          assert.equal(
            recoveryVaultFailure(result.failure).message,
            code === 'e2ee_recovery_vault_disabled'
              ? 'e2ee_recovery_disabled'
              : 'e2ee_recovery_unavailable'
          )
        })
      )
    )
  }
})

void test('5D P1-4: desktop history decode accepts 129-record pages and refuses 130-record pages', async () => {
  const makePage = (count) => ({
    workspaceId: 'workspace-p1-4',
    genesisHash: '11'.repeat(32),
    checkpoint: { headHash: '22'.repeat(32), length: count },
    startIndex: 0,
    recordsHex: Array.from({ length: count }, () => 'aa'),
    position: `p1:workspace-p1-4:${count}:tail:0`,
    nextCursor: null
  })
  const accepted = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        build(async () => response(makePage(129))),
        (client) => client.history({ workspaceId: 'workspace-p1-4', fromIndex: 0, limit: 129 })
      )
    )
  )
  assert.equal(accepted.recordsHex.length, 129)

  await assert.rejects(
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(
          build(async () => response(makePage(130))),
          (client) => client.history({ workspaceId: 'workspace-p1-4', fromIndex: 0, limit: 129 })
        )
      )
    ),
    (error) => error.reason === 'invalid-response'
  )
})

void test('joinSource reads positional history and streams checkpoint snapshots over snapshotRoutes', async () => {
  const genesisHex = '11'.repeat(32)
  const genesis = Result.getOrThrow(Bytes.genesisHash(Buffer.from(genesisHex, 'hex')))
  const snapshotBody = new Uint8Array([10, 20, 30, 40, 50])
  const digestBytes = new Uint8Array(32).fill(0xab)
  const stateDigest = Result.getOrThrow(Bytes.stateDigest(digestBytes))
  const chunkDigest = new Uint8Array(
    createHash('sha256')
      .update('lody-e2ee/snapshot-chunk/v1\0')
      .update(new Uint8Array([0, 0, 0, 0]))
      .update(snapshotBody)
      .digest()
  )
  const manifestBytes = Result.getOrThrow(
    encodeCbor([7, digestBytes, snapshotBody.length, 2_097_152, chunkDigest])
  )
  const archive = { manifest: manifestBytes, chunks: [snapshotBody] }
  const seenHeaders = []
  const client = build(
    async (url, init) => {
      const targetUrl = String(url)
      if (targetUrl.startsWith('https://synthetic.convex.site/')) {
        seenHeaders.push({
          url: targetUrl,
          auth: new Headers(init?.headers).get('authorization'),
          credential: new Headers(init?.headers).get('x-lody-e2ee-credential')
        })
        if (targetUrl.endsWith('/manifest')) {
          return new Response(archive.manifest, {
            status: 200,
            headers: { 'content-length': String(archive.manifest.length) }
          })
        }
        return new Response(archive.chunks[0], {
          status: 200,
          headers: { 'content-length': String(archive.chunks[0].length) }
        })
      }
      const {
        path,
        args: [args]
      } = JSON.parse(init.body)
      assert.equal(path, 'e2eeWorkspaces:history')
      assert.equal(args.fromIndex, 129)
      assert.equal(args.limit, 1)
      return response({
        workspaceId: 'workspace',
        genesisHash: genesisHex,
        checkpoint: { length: 130, headHash: '22'.repeat(32) },
        startIndex: 129,
        recordsHex: ['aabb'],
        position: 'p1:workspace:130:next',
        nextCursor: null
      })
    },
    {
      snapshotRoutes: {
        origin: 'https://synthetic.convex.site',
        sessionToken: async () => 'desktop-session-token'
      }
    }
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const cloud = yield* client
        const join = cloud.joinSource('workspace', genesis, {
          credential: 'synthetic-device-credential'
        })
        const page = yield* join.readRecords(129, 1)
        assert.equal(page.records.length, 1)
        assert.equal(page.tip.length, 130)
        assert.equal(page.nextOffset, 'p1:workspace:130:next')
        const downloaded = yield* join.readSnapshot(stateDigest, 4096)
        assert.deepEqual(downloaded, snapshotBody)
      })
    )
  )
  assert.equal(seenHeaders.length, 2)
  assert.equal(seenHeaders[0].auth, 'Bearer desktop-session-token')
  assert.equal(seenHeaders[0].credential, 'synthetic-device-credential')

  const withoutRoutes = build(async () => new Response('', { status: 500 }))
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const cloud = yield* withoutRoutes
        const join = cloud.joinSource('workspace', genesis)
        const outcome = yield* Effect.result(join.readSnapshot(stateDigest, 4096))
        assert.equal(Result.isFailure(outcome), true)
      })
    )
  )

  let abortedInChunk = false
  let chunkEntered
  const entered = new Promise((resolve) => {
    chunkEntered = resolve
  })
  let fetchAfterClose = 0
  let activeAccount = true
  const abortingScope = Effect.runSync(Scope.make())
  const scopedCloud = await Effect.runPromise(
    build(
      async (url, init) => {
        if (!activeAccount) {
          fetchAfterClose++
          return new Response('', { status: 500 })
        }
        const targetUrl = String(url)
        if (targetUrl.endsWith('/manifest')) {
          return new Response(archive.manifest, {
            status: 200,
            headers: { 'content-length': String(archive.manifest.length) }
          })
        }
        chunkEntered()
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedInChunk = true
              reject(new DOMException('Aborted', 'AbortError'))
            },
            { once: true }
          )
        })
      },
      {
        snapshotRoutes: {
          origin: 'https://synthetic.convex.site',
          accountActive: () => activeAccount,
          sessionToken: async () => 'desktop-session-token'
        }
      }
    ).pipe(Scope.provide(abortingScope))
  )
  const callerAbort = new AbortController()
  let callerAbortedInChunk = false
  let callerChunkEntered
  const callerEntered = new Promise((resolve) => {
    callerChunkEntered = resolve
  })
  const callerCloud = await Effect.runPromise(
    build(
      async (url, init) => {
        const targetUrl = String(url)
        if (targetUrl.endsWith('/manifest')) {
          return new Response(archive.manifest, {
            status: 200,
            headers: { 'content-length': String(archive.manifest.length) }
          })
        }
        callerChunkEntered()
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              callerAbortedInChunk = true
              reject(new DOMException('Aborted', 'AbortError'))
            },
            { once: true }
          )
        })
      },
      {
        snapshotRoutes: {
          origin: 'https://synthetic.convex.site',
          accountActive: () => activeAccount,
          sessionToken: async () => 'desktop-session-token'
        }
      }
    ).pipe(Scope.provide(abortingScope))
  )
  const callerJoin = callerCloud.joinSource(
    'workspace',
    genesis,
    { credential: 'synthetic-device-credential' },
    callerAbort.signal
  )
  const callerInFlight = Effect.runPromise(
    Effect.result(callerJoin.readSnapshot(stateDigest, 4096))
  )
  await callerEntered
  callerAbort.abort()
  const callerOutcome = await callerInFlight
  assert.equal(callerAbortedInChunk, true)
  assert.equal(Result.isFailure(callerOutcome), true)

  const scopedJoin = scopedCloud.joinSource('workspace', genesis, {
    credential: 'synthetic-device-credential'
  })
  const inFlight = Effect.runPromise(Effect.result(scopedJoin.readSnapshot(stateDigest, 4096)))
  await entered
  await Effect.runPromise(Scope.close(abortingScope, Exit.void))
  const abortedOutcome = await inFlight
  assert.equal(abortedInChunk, true)
  assert.equal(Result.isFailure(abortedOutcome), true)
  activeAccount = false
  const postSwitchOutcome = await Effect.runPromise(
    Effect.result(scopedJoin.readSnapshot(stateDigest, 4096))
  )
  assert.equal(Result.isFailure(postSwitchOutcome), true)
  assert.equal(fetchAfterClose, 0)

  // Open scope with switched account still refuses snapshot reads without calling fetch or sessionToken.
  let switchedTokenCalls = 0
  let switchedFetchCalls = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const switchedCloud = yield* build(
          async () => {
            switchedFetchCalls++
            return new Response('', { status: 500 })
          },
          {
            snapshotRoutes: {
              origin: 'https://synthetic.convex.site',
              accountActive: () => false,
              sessionToken: async () => {
                switchedTokenCalls++
                return 'new-account-token'
              }
            }
          }
        )
        const switchedJoin = switchedCloud.joinSource('workspace', genesis, {
          credential: 'old-account-device-credential'
        })
        const outcome = yield* Effect.result(switchedJoin.readSnapshot(stateDigest, 4096))
        assert.equal(Result.isFailure(outcome), true)
      })
    )
  )
  assert.equal(switchedTokenCalls, 0)
  assert.equal(switchedFetchCalls, 0)

  let cachedHistoryFetches = 0
  let cachedAccountActive = true
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const cachedCloud = yield* build(
          async () => {
            cachedHistoryFetches++
            return response({
              workspaceId: 'workspace',
              genesisHash: genesisHex,
              checkpoint: { length: 130, headHash: '22'.repeat(32) },
              startIndex: 129,
              recordsHex: ['aabb'],
              position: 'p1:workspace:130:next',
              nextCursor: null
            })
          },
          {
            now: () => 1_000_000,
            convexToken: async () => ({ data: { token: jwtExpiringAt(1_000 + 600, 1) } }),
            accountActive: () => cachedAccountActive
          }
        )
        const cachedJoin = cachedCloud.joinSource('workspace', genesis, {
          credential: 'old-account-device-credential'
        })
        const firstPage = yield* cachedJoin.readRecords(129, 1)
        assert.equal(firstPage.records.length, 1)
        cachedAccountActive = false
        const afterSwitch = yield* Effect.result(cachedJoin.readRecords(129, 1))
        assert.equal(Result.isFailure(afterSwitch), true)
      })
    )
  )
  assert.equal(cachedHistoryFetches, 1)

  let retryHistoryFetches = 0
  let retryAccountActive = true
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const retryCloud = yield* build(
          async () => {
            retryHistoryFetches++
            return new Response('gateway blip', { status: 503 })
          },
          {
            now: () => 1_000_000,
            convexToken: async () => ({ data: { token: jwtExpiringAt(1_000 + 600, 1) } }),
            accountActive: () => retryAccountActive,
            retryDelay: async () => {
              retryAccountActive = false
            }
          }
        )
        const retryJoin = retryCloud.joinSource('workspace', genesis, {
          credential: 'old-account-device-credential'
        })
        const retryOutcome = yield* Effect.result(retryJoin.readRecords(129, 1))
        assert.equal(Result.isFailure(retryOutcome), true)
      })
    )
  )
  assert.equal(retryHistoryFetches, 1)

  let tokenSignalAborted = false
  let tokenEntered
  const tokenWait = new Promise((resolve) => {
    tokenEntered = resolve
  })
  const tokenAbort = new AbortController()
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const tokenCloud = yield* build(async () => new Response('', { status: 500 }), {
          snapshotRoutes: {
            origin: 'https://synthetic.convex.site',
            sessionToken: async (sig) => {
              tokenEntered()
              return await new Promise((_resolve, reject) => {
                sig?.addEventListener(
                  'abort',
                  () => {
                    tokenSignalAborted = true
                    reject(new DOMException('Aborted', 'AbortError'))
                  },
                  { once: true }
                )
              })
            }
          }
        })
        const tokenJoin = tokenCloud.joinSource('workspace', genesis, undefined, tokenAbort.signal)
        const pending = Effect.runPromise(Effect.result(tokenJoin.readSnapshot(stateDigest, 4096)))
        yield* Effect.promise(() => tokenWait)
        tokenAbort.abort()
        const outcome = yield* Effect.promise(() => pending)
        assert.equal(Result.isFailure(outcome), true)
      })
    )
  )
  assert.equal(tokenSignalAborted, true)

  let fiberSignalAborted = false
  let fiberTokenEntered
  const fiberTokenWait = new Promise((resolve) => {
    fiberTokenEntered = resolve
  })
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const tokenCloud = yield* build(async () => new Response('', { status: 500 }), {
          snapshotRoutes: {
            origin: 'https://synthetic.convex.site',
            sessionToken: async (sig) => {
              fiberTokenEntered()
              return await new Promise((_resolve, reject) => {
                sig?.addEventListener(
                  'abort',
                  () => {
                    fiberSignalAborted = true
                    reject(new DOMException('Aborted', 'AbortError'))
                  },
                  { once: true }
                )
              })
            }
          }
        })
        const tokenJoin = tokenCloud.joinSource('workspace', genesis)
        const fiber = yield* Effect.forkChild(tokenJoin.readSnapshot(stateDigest, 4096))
        yield* Effect.promise(() => fiberTokenWait)
        yield* Fiber.interrupt(fiber)
      })
    )
  )
  assert.equal(fiberSignalAborted, true)

  const chunk0 = new Uint8Array(2_097_152).fill(0x31)
  const chunk1 = new Uint8Array(64).fill(0x32)
  const fullSnapshot = new Uint8Array(chunk0.byteLength + chunk1.byteLength)
  fullSnapshot.set(chunk0, 0)
  fullSnapshot.set(chunk1, chunk0.byteLength)
  const fullDigestBytes = new Uint8Array(32).fill(0xcd)
  const fullDigest = Result.getOrThrow(Bytes.stateDigest(fullDigestBytes))
  const digestChunk = (index, bytes) => {
    const idx = new Uint8Array(4)
    new DataView(idx.buffer).setUint32(0, index, false)
    return new Uint8Array(
      createHash('sha256')
        .update('lody-e2ee/snapshot-chunk/v1\0')
        .update(idx)
        .update(bytes)
        .digest()
    )
  }
  const chunkDigests = new Uint8Array(64)
  chunkDigests.set(digestChunk(0, chunk0), 0)
  chunkDigests.set(digestChunk(1, chunk1), 32)
  const manifestBody = Result.getOrThrow(
    encodeCbor([7, fullDigestBytes, fullSnapshot.byteLength, 2_097_152, chunkDigests])
  )
  const fetchedPaths = []
  let failChunk1Once = true
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sharedCloud = yield* build(
          async (url) => {
            const path = new URL(String(url)).pathname
            fetchedPaths.push(path)
            if (path.endsWith('/manifest')) {
              return new Response(manifestBody, {
                status: 200,
                headers: { 'content-length': String(manifestBody.byteLength) }
              })
            }
            if (path.endsWith('/chunks/0')) {
              return new Response(chunk0, {
                status: 200,
                headers: { 'content-length': String(chunk0.byteLength) }
              })
            }
            if (path.endsWith('/chunks/1')) {
              if (failChunk1Once) {
                failChunk1Once = false
                return new Response('transient', { status: 503 })
              }
              return new Response(chunk1, {
                status: 200,
                headers: { 'content-length': String(chunk1.byteLength) }
              })
            }
            return new Response('', { status: 404 })
          },
          {
            snapshotRoutes: {
              origin: 'https://synthetic.convex.site',
              sessionToken: async () => 'tok'
            }
          }
        )
        const budget = 4 * 1024 * 1024
        const firstAttempt = yield* Effect.result(
          sharedCloud.joinSource('workspace', genesis).readSnapshot(fullDigest, budget)
        )
        assert.equal(Result.isFailure(firstAttempt), true)
        const secondAttempt = yield* sharedCloud
          .joinSource('workspace', genesis)
          .readSnapshot(fullDigest, budget)
        assert.deepEqual(secondAttempt, fullSnapshot)
      })
    )
  )
  assert.equal(fetchedPaths.filter((p) => p.endsWith('/chunks/0')).length, 1)

  const tightDigestBytes = new Uint8Array(32).fill(0xef)
  const tightDigest = Result.getOrThrow(Bytes.stateDigest(tightDigestBytes))
  const tightManifest = Result.getOrThrow(
    encodeCbor([7, tightDigestBytes, fullSnapshot.byteLength, 2_097_152, chunkDigests])
  )
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        let chunk0Calls = 0
        let chunk1Calls = 0
        const tightCloud = yield* build(
          async (url) => {
            const path = new URL(String(url)).pathname
            if (path.endsWith('/manifest')) {
              return new Response(tightManifest, {
                status: 200,
                headers: { 'content-length': String(tightManifest.byteLength) }
              })
            }
            if (path.endsWith('/chunks/0')) {
              chunk0Calls++
              return new Response(chunk0, {
                status: 200,
                headers: { 'content-length': String(chunk0.byteLength) }
              })
            }
            if (path.endsWith('/chunks/1')) {
              chunk1Calls++
              if (chunk1Calls <= 3) {
                return new Response(chunk1.subarray(0, 32), {
                  status: 200,
                  headers: { 'content-length': String(chunk1.byteLength) }
                })
              }
              return new Response(chunk1, {
                status: 200,
                headers: { 'content-length': String(chunk1.byteLength) }
              })
            }
            return new Response('', { status: 404 })
          },
          {
            snapshotRoutes: {
              origin: 'https://synthetic.convex.site',
              sessionToken: async () => 'tok'
            }
          }
        )
        const exactBudget = fullSnapshot.byteLength
        const first = yield* Effect.result(
          tightCloud.joinSource('workspace', genesis).readSnapshot(tightDigest, exactBudget)
        )
        assert.equal(Result.isFailure(first), true)
        assert.equal(first.failure?.cause?.code, 'truncated')
        // Retry must not be permanently locked out and must resume from cached verified chunk 0.
        const retry = yield* tightCloud
          .joinSource('workspace', genesis)
          .readSnapshot(tightDigest, exactBudget)
        assert.deepEqual(retry, fullSnapshot)
        assert.equal(chunk0Calls, 1)
      })
    )
  )
})

void test('contentStreamGcToken calls e2eeContent:contentStreamGcToken, decodes shardHostSuffix, and preserves GC refusal codes', async () => {
  const seen = []
  let mode = 'ok'
  const fetch = async (_url, init) => {
    const { path, args } = JSON.parse(init.body)
    seen.push({ path, args: args[0] })
    if (path !== 'e2eeContent:contentStreamGcToken') {
      throw new Error(`Unexpected endpoint ${path}`)
    }
    if (mode === 'not_enabled') {
      return Response.json(
        { status: 'error', errorMessage: 'off', errorData: { code: 'stream_gc_not_enabled' } },
        { status: 560 }
      )
    }
    if (mode === 'forbidden') {
      return Response.json(
        {
          status: 'error',
          errorMessage: 'forbidden',
          errorData: { code: 'e2ee_stream_gc_forbidden' }
        },
        { status: 560 }
      )
    }
    if (mode === 'missing_action') {
      return Response.json(
        {
          status: 'error',
          errorMessage: 'Could not find public function for e2eeContent:contentStreamGcToken'
        },
        { status: 560 }
      )
    }
    return response({
      token: 'synthetic-gc-jwt',
      bucketId: 'lody-ec',
      gatewayBaseUrl: 'https://synthetic.invalid',
      shardHostSuffix: 'streams.synthetic.invalid',
      expiresIn: 300,
      expiresAt: 300_000
    })
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* build(fetch)
        const grant = yield* client.contentStreamGcToken({
          workspaceId: 'workspace',
          credential: '33'.repeat(32),
          rejectedToken: 'old-jwt'
        })
        assert.deepEqual(grant, {
          token: 'synthetic-gc-jwt',
          bucketId: 'lody-ec',
          gatewayBaseUrl: 'https://synthetic.invalid',
          shardHostSuffix: 'streams.synthetic.invalid',
          expiresIn: 300,
          expiresAt: 300_000
        })
        assert.deepEqual(seen[0], {
          path: 'e2eeContent:contentStreamGcToken',
          args: {
            workspaceId: 'workspace',
            credential: '33'.repeat(32),
            rejectedToken: 'old-jwt'
          }
        })

        mode = 'not_enabled'
        const off = yield* Effect.result(
          client.contentStreamGcToken({ workspaceId: 'workspace', credential: '33'.repeat(32) })
        )
        assert.equal(Result.isFailure(off), true)
        assert.equal(off.failure?.code, 'stream_gc_not_enabled')

        mode = 'forbidden'
        const forb = yield* Effect.result(
          client.contentStreamGcToken({ workspaceId: 'workspace', credential: '33'.repeat(32) })
        )
        assert.equal(Result.isFailure(forb), true)
        assert.equal(forb.failure?.code, 'e2ee_stream_gc_forbidden')

        mode = 'missing_action'
        const missing = yield* Effect.result(
          client.contentStreamGcToken({ workspaceId: 'workspace', credential: '33'.repeat(32) })
        )
        assert.equal(Result.isFailure(missing), true)
        assert.equal(missing.failure?.code, 'stream_gc_not_enabled')
      })
    )
  )
})
