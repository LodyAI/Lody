import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { register } from '../../cli/node_modules/tsx/dist/esm/api/index.mjs'

register({ tsconfig: fileURLToPath(new URL('../../cli/tsconfig.json', import.meta.url)) })

const [
  { createCloudE2eePort },
  { getLogger },
  { makeDesktopLocalPairing },
  { makeNodeE2eeCustody },
  { encodeCbor },
  {
    Bytes,
    accountUserId,
    commitEpochKey,
    hashRecordBytes,
    prepareEpochEnvelope,
    prepareLedgerCommand,
    prepareLedgerRecord,
    sealHistoryPacket,
    signGenesisRecord,
    signLedgerRecord,
    verifyLedger
  },
  { Effect, Exit, Result, Scope }
] = await Promise.all([
  import('../../cli/src/lib/cloud-cli-port.ts'),
  import('../../cli/src/utils/logger.ts'),
  import('../src/main/services/e2ee-local-pairing.mts'),
  import('../../../packages/e2ee-core/src/adapters/node-custody/index.ts'),
  import('../../../packages/e2ee-core/src/internal/foundation/cbor.ts'),
  import('../../../packages/e2ee-core/src/protocol/index.ts'),
  import('../../cli/node_modules/effect/dist/index.js')
])

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'))

function ok<T>(res: { _tag: string; success?: T; failure?: unknown }): T {
  if (Result.isSuccess(res as never)) return (res as { success: T }).success
  throw new Error(`E2EE Result failed: ${JSON.stringify(res.failure)}`)
}

export type TestAccount = { userId: string; cliToken: string; email: string; machineId: string }

async function convexCall(
  cloudUrl: string,
  cliToken: string,
  kind: 'query' | 'mutation' | 'action',
  path: string,
  args: Record<string, unknown>
) {
  const res = await fetch(`${cloudUrl}/api/${kind}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cliToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ path, args })
  })
  const text = await res.text()
  const parsed = JSON.parse(text)
  if (!res.ok || parsed?.status === 'error') {
    throw new Error(`convex ${path} failed (${res.status}): ${text}`)
  }
  return parsed.value
}

export async function createOwnerFixture(
  cloudUrl: string,
  account: TestAccount,
  workspaceId: string,
  custodyDir: string
) {
  await mkdir(custodyDir, { recursive: true, mode: 0o700 })
  await chmod(custodyDir, 0o700)
  const wrappingKey = randomBytes(32)
  const scope = Scope.makeUnsafe()
  const custody = await Effect.runPromise(
    makeNodeE2eeCustody({
      directory: custodyDir,
      wrapper: {
        protection: 'os-keystore',
        wrap: async (value: string) => {
          const nonce = randomBytes(12)
          const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce)
          return Buffer.concat([
            nonce,
            cipher.update(Buffer.from(value, 'utf8')),
            cipher.final(),
            cipher.getAuthTag()
          ])
        },
        unwrap: async (value: Uint8Array) => {
          const decipher = createDecipheriv('aes-256-gcm', wrappingKey, value.subarray(0, 12))
          decipher.setAuthTag(value.subarray(-16))
          return {
            result: Buffer.concat([
              decipher.update(value.subarray(12, -16)),
              decipher.final()
            ]).toString('utf8'),
            shouldReEncrypt: false
          }
        }
      }
    }).pipe(Scope.provide(scope))
  )
  const membershipId = ok(Bytes.membershipId(randomBytes(16)))
  const preparedOwner = await Effect.runPromise(custody.prepareDevice())
  const userId = ok(accountUserId(account.userId))
  const epoch0Bytes = randomBytes(32)
  const epoch0Key = ok(Bytes.epochKey(epoch0Bytes))
  const { genesis, record: genesisRecord } = await Effect.runPromise(
    signGenesisRecord({
      signer: preparedOwner.ledgerSigner,
      initialKey: epoch0Key,
      membershipId,
      userId
    })
  )
  const owner = await Effect.runPromise(custody.retainDevice(genesis, preparedOwner))
  const ownerDeviceId = ok(Bytes.deviceId(owner.deviceId))
  const { credential: ownerCredential, credentialHash } = await Effect.runPromise(
    custody.prepareDeviceCredential(genesis, owner.deviceId)
  )
  const genesisHash = hex(genesis.toBytes())
  const records: Uint8Array[] = [genesisRecord]
  const epochs = new Map<number, Uint8Array>([[0, epoch0Bytes]])
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE records(position INTEGER PRIMARY KEY, record BLOB NOT NULL)')
  db.prepare('INSERT INTO records VALUES(?,?)').run(0, genesisRecord)
  const currentView = () =>
    ok(
      verifyLedger({
        anchor: genesis,
        records,
        checkpoint: { head: hashRecordBytes(records.at(-1)!), length: records.length }
      })
    )

  await convexCall(cloudUrl, account.cliToken, 'action', 'e2eeWorkspaces:create', {
    accountId: account.userId,
    name: 'Shell-2 Recovery Workspace',
    slug: `shell2-${randomBytes(3).toString('hex')}`,
    requestId: `shell2-create-${randomUUID()}`,
    developerMode: true,
    genesisRecordHex: hex(genesisRecord),
    deviceCredentialHash: credentialHash
  })

  const declare = await Effect.runPromise(
    signLedgerRecord(
      ok(
        prepareLedgerCommand(currentView(), ownerDeviceId, {
          _tag: 'DeclareCapabilities',
          capabilities: [1, 2]
        })
      ),
      owner.ledgerSigner
    )
  )
  await convexCall(cloudUrl, account.cliToken, 'action', 'e2eeWorkspaces:appendRecord', {
    workspaceId,
    requestId: `shell2-cap-${randomUUID()}`,
    recordHex: hex(declare)
  })
  records.push(declare)
  db.prepare('INSERT INTO records VALUES(?,?)').run(records.length - 1, declare)

  const cloudPort = createCloudE2eePort({
    authBaseUrl: cloudUrl,
    authSiteUrl: cloudUrl,
    token: account.cliToken,
    logger: getLogger('shell2-helper')
  })

  return {
    workspaceId,
    account,
    custody,
    scope,
    cloudPort,
    genesis,
    genesisHash,
    owner,
    ownerDeviceId,
    ownerCredential,
    records,
    epochs,
    db,
    currentView
  }
}

export async function pairElectronDaemon(
  udsPost: (path: string, body: unknown) => Promise<{ status: number; data: any; raw: string }>,
  fixture: Awaited<ReturnType<typeof createOwnerFixture>>,
  cloudUrl: string,
  machineId: string
): Promise<string> {
  const desktop = makeDesktopLocalPairing({
    db: fixture.db,
    workspaceId: fixture.workspaceId,
    genesis: fixture.genesis,
    signer: fixture.owner,
    ledgerSigner: fixture.owner.ledgerSigner,
    current: () => Effect.succeed(fixture.currentView())
  })
  const context = await Effect.runPromise(desktop.context())
  const prepRes = await udsPost('/e2ee/pairing', {
    version: 2,
    type: 'prepare',
    accountId: fixture.account.userId,
    workspaceId: fixture.workspaceId,
    machineId,
    ...context
  })
  if (prepRes.status !== 200 || prepRes.data?.ok !== true) {
    throw new Error(`prepare failed (${prepRes.status}): ${prepRes.raw}`)
  }
  const material = prepRes.data
  const staged = await Effect.runPromise(
    desktop.stage({ ok: true, type: 'prepare', machineId, ...material })
  )
  if (staged.admitted !== false) {
    throw new Error(`expected uncommitted stage before approve`)
  }
  const admission = await Effect.runPromise(desktop.approve(context.pairingSessionId))
  if (!admission) throw new Error('desktop.approve returned null')
  const rec = Buffer.from(admission.recordHex, 'hex')
  await convexCall(
    cloudUrl,
    fixture.account.cliToken,
    'action',
    'e2eeWorkspaces:appendRecord',
    admission
  )
  fixture.records.push(rec)
  fixture.db.prepare('INSERT INTO records VALUES(?,?)').run(fixture.records.length - 1, rec)
  await Effect.runPromise(desktop.confirmed(context.pairingSessionId))

  const epoch0 = ok(Bytes.epochKey(fixture.epochs.get(0)!))
  const env = await Effect.runPromise(
    prepareEpochEnvelope({
      context: {
        genesis: fixture.genesis,
        epoch: ok(Bytes.epochNumber(0)),
        sender: ok(Bytes.deviceId(fixture.owner.deviceId)),
        recipient: ok(Bytes.deviceId(unhex(material.deviceId)))
      },
      key: epoch0,
      signer: fixture.owner.ledgerSigner,
      ledger: () => Effect.succeed(fixture.currentView())
    })
  )
  await fixture.cloudPort.mailboxCall('put', {
    workspaceId: fixture.workspaceId,
    credential: fixture.ownerCredential,
    id: `0000${randomBytes(14).toString('hex')}`,
    frameHex: hex(env)
  })
  const actRes = await udsPost('/e2ee/pairing', {
    version: 2,
    type: 'activate',
    machineId,
    accountId: fixture.account.userId,
    workspaceId: fixture.workspaceId,
    genesisHash: fixture.genesisHash,
    approverDeviceId: context.approverDeviceId,
    approverSigningPublicKey: context.approverSigningPublicKey,
    checkpointPosition: context.checkpointPosition,
    checkpointHash: context.checkpointHash,
    pairingSessionId: context.pairingSessionId,
    machineDeviceId: material.deviceId
  })
  if (actRes.status !== 200 || actRes.data?.ok !== true) {
    throw new Error(`activate failed (${actRes.status}): ${actRes.raw}`)
  }
  return material.deviceId as string
}

export async function buildSignedRevocationRecordHex(
  fixture: Awaited<ReturnType<typeof createOwnerFixture>>,
  targetDeviceIdHex: string
): Promise<string> {
  const view = fixture.currentView()
  const nextEpochNum = Math.max(...fixture.epochs.keys()) + 1
  const nextKey = ok(Bytes.epochKey(randomBytes(32)))
  const prevKey = ok(Bytes.epochKey(fixture.epochs.get(nextEpochNum - 1)!))
  const commitment = ok(commitEpochKey(fixture.genesis, nextEpochNum, nextKey))
  const packet = ok(
    sealHistoryPacket({
      genesis: fixture.genesis,
      epoch: nextEpochNum,
      currentKey: nextKey,
      previousKey: prevKey
    })
  )
  const tag = view.inspectState().cloudMachines.has(targetDeviceIdHex) ? 16 : 12
  const body = ok(
    encodeCbor([
      view.head.toBytes(),
      fixture.ownerDeviceId.toBytes(),
      [
        tag,
        ok(Bytes.deviceId(unhex(targetDeviceIdHex))).toBytes(),
        nextEpochNum,
        commitment.toBytes(),
        packet
      ]
    ])
  )
  const signed = await Effect.runPromise(
    signLedgerRecord(ok(prepareLedgerRecord(view, body)), fixture.owner.ledgerSigner)
  )
  return hex(signed)
}

export async function buildSignedUpgradeRecordHex(
  fixture: Awaited<ReturnType<typeof createOwnerFixture>>,
  requiredVersion: number
): Promise<string> {
  const body = [
    hashRecordBytes(fixture.records.at(-1)!).toBytes(),
    fixture.ownerDeviceId.toBytes(),
    [9, [1, 2, requiredVersion]]
  ]
  const sig = await Effect.runPromise(
    fixture.owner.ledgerSigner.signControl(
      new TextEncoder().encode('lody-e2ee/sig/v2\0'),
      ok(encodeCbor(body))
    )
  )
  return hex(ok(encodeCbor([body, sig])))
}

function udsPostDirect(
  socketPath: string,
  token: string,
  path: string,
  body: unknown
): Promise<{ status: number; data: any; raw: string }> {
  return new Promise((resolveReq, reject) => {
    const payload = JSON.stringify(body)
    const req = httpRequest(
      {
        socketPath,
        path,
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'x-lody-local-control': '1',
          'x-lody-local-token': token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload)
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let data: unknown = raw
          try {
            data = JSON.parse(raw)
          } catch {}
          resolveReq({ status: res.statusCode ?? 0, data, raw })
        })
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
}

if (process.argv.includes('--stdio')) {
  const fixtures = new Map<string, Awaited<ReturnType<typeof createOwnerFixture>>>()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line) as { id: number; op: string; params: Record<string, any> }
    try {
      let result: unknown
      switch (msg.op) {
        case 'createOwnerFixture': {
          const id = randomUUID()
          const fx = await createOwnerFixture(
            msg.params.cloudUrl,
            msg.params.account,
            msg.params.workspaceId,
            msg.params.custodyDir
          )
          fixtures.set(id, fx)
          result = { fixtureId: id }
          break
        }
        case 'pairElectronDaemon': {
          const fx = fixtures.get(msg.params.fixtureId)
          if (!fx) throw new Error(`unknown fixtureId ${msg.params.fixtureId}`)
          result = await pairElectronDaemon(
            (path, body) => udsPostDirect(msg.params.socketPath, msg.params.token, path, body),
            fx,
            msg.params.cloudUrl,
            msg.params.machineId
          )
          break
        }
        case 'buildSignedRevocationRecordHex': {
          const fx = fixtures.get(msg.params.fixtureId)
          if (!fx) throw new Error(`unknown fixtureId ${msg.params.fixtureId}`)
          result = await buildSignedRevocationRecordHex(fx, msg.params.targetDeviceIdHex)
          break
        }
        case 'buildSignedUpgradeRecordHex': {
          const fx = fixtures.get(msg.params.fixtureId)
          if (!fx) throw new Error(`unknown fixtureId ${msg.params.fixtureId}`)
          result = await buildSignedUpgradeRecordHex(fx, msg.params.requiredVersion)
          break
        }
        case 'dispose': {
          const fx = fixtures.get(msg.params.fixtureId)
          if (fx) {
            fx.db.close()
            await Effect.runPromise(Scope.close(fx.scope, Exit.void))
            fixtures.delete(msg.params.fixtureId)
          }
          result = true
          break
        }
        default:
          throw new Error(`unknown op: ${msg.op}`)
      }
      process.stdout.write(`${JSON.stringify({ id: msg.id, ok: true, result })}\n`)
    } catch (err) {
      process.stdout.write(
        `${JSON.stringify({ id: msg.id, ok: false, error: err instanceof Error ? (err.stack ?? err.message) : String(err) })}\n`
      )
    }
  })
}
