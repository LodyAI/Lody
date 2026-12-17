import { deviceByTransportKey } from '@lody/e2ee-core/protocol'
import { randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Effect, Result } from 'effect'
import {
  Bytes,
  hashRecordBytes,
  decodeRecord,
  deviceIdOf,
  checkLedgerCommand,
  evidenceKeyBundle,
  latestVerifiedCheckpoint,
  prepareLedgerCommand,
  signLedgerRecord,
  type DeviceKeySigner,
  type LedgerView
} from '@lody/e2ee-core/protocol'
import { verifyDevicePossession } from '@lody/e2ee-client/pairing'
import {
  LocalE2eePrepareResponseV2Schema as LocalE2eePrepareResponseSchema,
  type LocalE2eePrepareResponseV2 as LocalE2eePrepareResponse
} from '@lody/shared/e2ee-local-pairing'
import { verifyDeviceCredentialBindingV2 } from '@lody/shared/e2ee-device-signature'
import type { E2eeAppendRecordRequest } from '@lody/cloud-api'

const hex = (value: Uint8Array) => Buffer.from(value).toString('hex')
const raw = (value: string) => new Uint8Array(Buffer.from(value, 'hex'))
const failure = (code: string, cause?: unknown) =>
  Object.assign(new Error(`e2ee_${code}`, { cause }), { code })
type PairingRow = {
  session: string
  material: string | null
  request_id: string | null
  record: Uint8Array | null
}

/** Workspace-local approval journal. The owning host serializes these local
 * operations and closes its database only after admitted native signing ends.
 * No cloud call occurs here, and cancellation before approval signs nothing. */
export function makeDesktopLocalPairing(input: {
  db: DatabaseSync
  journal?: 'remote'
  workspaceId: string
  genesis: Bytes.GenesisHash
  /** Ed25519 transport key: names this device in the verified device table. */
  signer: { readonly publicKey: Bytes.SigningPublicKey }
  /** Post-quantum signer of the admission record. */
  ledgerSigner: DeviceKeySigner
  current: () => Effect.Effect<LedgerView, unknown>
}) {
  const pairingTable = input.journal === 'remote' ? 'remote_local_pairing' : 'local_pairing'
  const archivedTable =
    input.journal === 'remote' ? 'remote_archived_local_pairings' : 'archived_local_pairings'
  const retiredTable =
    input.journal === 'remote' ? 'retired_remote_local_pairings' : 'retired_local_pairings'
  function sql<A>(work: () => A) {
    return Effect.try({
      try: work,
      catch: (error) =>
        error &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string' &&
        [
          'conflict',
          'corrupt',
          'invalid-input',
          'local-evidence-conflict',
          'pairing_key_revoked'
        ].includes(error.code)
          ? error
          : failure('storage', error)
    })
  }
  input.db.exec(
    `CREATE TABLE IF NOT EXISTS ${pairingTable}(id INTEGER PRIMARY KEY CHECK(id=1), session TEXT NOT NULL, material TEXT, request_id TEXT, record BLOB)`
  )
  // Only empty unsigned attempts enter this archive. Machine originals remain in CLI.
  input.db.exec(`CREATE TABLE IF NOT EXISTS ${retiredTable}(session TEXT PRIMARY KEY)`)
  // The checkpoint each session's handoff pinned; `activate` echoes it (formats-v1 §16.2).
  const anchorTable = `${pairingTable}_anchors`
  input.db.exec(
    `CREATE TABLE IF NOT EXISTS ${anchorTable}(session TEXT PRIMARY KEY, position INTEGER NOT NULL, hash TEXT NOT NULL)`
  )
  const read = () =>
    input.db.prepare(`SELECT * FROM ${pairingTable} WHERE id=1`).get() as PairingRow | undefined
  const membership = (view: LedgerView) => {
    const state = view.inspectState()
    const device = deviceByTransportKey(state, input.signer.publicKey)
    if (
      !device ||
      device.kind !== 'personal' ||
      !state.members.has(hex(device.membershipId.toBytes()))
    )
      throw failure('invalid-input')
    return device.membershipId
  }
  const material = (row: PairingRow): LocalE2eePrepareResponse => {
    if (!row.material) throw failure('invalid-input')
    const parsed = LocalE2eePrepareResponseSchema.safeParse(JSON.parse(row.material))
    if (!parsed.success || parsed.data.pairingSessionId !== row.session) throw failure('corrupt')
    return parsed.data
  }
  /** The P-384 credential binding v2 (formats-v1 §15) under the key the machine's own
   * evidence names. Checked before any synchronous use of the row's material. */
  const bound = Effect.fnUntraced(function* (row: PairingRow | undefined) {
    if (!row?.material) return
    const value = yield* sql(() => material(row))
    const bundle = evidenceKeyBundle(raw(value.possessionEvidenceHex))
    if (Result.isFailure(bundle)) return yield* Effect.fail(failure('invalid-input'))
    const valid = yield* verifyDeviceCredentialBindingV2(
      {
        genesis: input.genesis.toBytes(),
        pairingSessionId: raw(row.session),
        deviceId: raw(value.deviceId),
        credentialHash: raw(value.credentialHash)
      },
      bundle.success.signingPublicKey,
      raw(value.bindingSignature)
    ).pipe(Effect.mapError((cause) => failure('storage', cause)))
    if (!valid) return yield* Effect.fail(failure('invalid-input'))
  })
  /** Synchronous checks of material whose binding `bound` already verified. */
  const checkedMaterial = (row: PairingRow, view: LedgerView) => {
    const value = material(row)
    const bundle = evidenceKeyBundle(raw(value.possessionEvidenceHex))
    if (Result.isFailure(bundle)) throw failure('invalid-input')
    const publicKey = Result.getOrThrow(Bytes.signingPublicKey(bundle.success.transportPublicKey))
    const ownMembership = membership(view)
    const possession = verifyDevicePossession({
      genesis: input.genesis,
      membershipId: ownMembership,
      kind: 'machine',
      machineId: value.machineId,
      evidence: raw(value.possessionEvidenceHex),
      deviceId: raw(value.deviceId),
      transportPublicKey: publicKey.toBytes(),
      encryptionPublicKey: bundle.success.encryptionPublicKey
    })
    if (Result.isFailure(possession)) throw failure('invalid-input')
    return { value, publicKey, ownMembership, possession: possession.success }
  }
  const check = (row: PairingRow, view: LedgerView) => {
    const { value, publicKey, ownMembership, possession } = checkedMaterial(row, view)
    const admitted = deviceByTransportKey(view.inspectState(), publicKey)
    if (admitted) {
      if (
        admitted.kind !== 'machine' ||
        admitted.machineId !== value.machineId ||
        !admitted.membershipId.equals(ownMembership) ||
        hex(admitted.deviceId.toBytes()) !== value.deviceId
      )
        throw failure('conflict')
      return { value, admitted: true, proposal: null, evidence: possession.evidence }
    }
    const command = {
      _tag: 'AdmitDevice' as const,
      kind: 'machine' as const,
      machineId: value.machineId,
      replaces:
        [...view.inspectState().devices.values()].find(
          (device) => device.kind === 'machine' && device.machineId === value.machineId
        )?.deviceId ?? null,
      keyBundle: possession.keyBundle,
      possessionDigest: possession.possessionDigest
    }
    // The CLI uses prepareDeviceAdmission; this core gate independently checks
    const signer = Result.getOrThrow(Bytes.deviceId(input.ledgerSigner.deviceId))
    const eligible = checkLedgerCommand(view, signer, command)
    // Core never readmits a key from device history: the machine must create a new identity.
    if (Result.isFailure(eligible))
      throw failure(eligible.failure.code === 'replay' ? 'pairing_key_revoked' : 'invalid-input')
    const proposal = prepareLedgerCommand(view, signer, command)
    return {
      value,
      admitted: false,
      proposal: Result.isSuccess(proposal) ? proposal.success : null,
      evidence: possession.evidence
    }
  }
  // Only verified original history can settle a signed journal. A missing
  // device/current head alone cannot prove that an uncertain append lost CAS.
  const settled = (row: PairingRow, view: LedgerView) => {
    const originals = input.db
      .prepare('SELECT record FROM records WHERE position < ?')
      .all(view.length)
    if (!row.record && !row.request_id) {
      // A real admission settles unsigned staging even if the device was later
      const { value, publicKey, possession } = checkedMaterial(row, view)
      if (deviceByTransportKey(view.inspectState(), publicKey) !== undefined)
        return check(row, view).admitted
      return originals.some((item) => {
        const body = Result.getOrThrow(decodeRecord(item.record as Uint8Array)).body
        return (
          body.type === 'ordinary' &&
          body.operation.type === 'admitDevice' &&
          body.operation.kind === 'machine' &&
          hex(deviceIdOf(body.operation.keyBundle)) === value.deviceId &&
          body.operation.possessionDigest.equals(possession.possessionDigest)
        )
      })
    }
    if (!row.record || !row.request_id) throw failure('corrupt')
    const signed = Result.getOrThrow(decodeRecord(row.record)).body
    if (signed.type !== 'ordinary') throw failure('corrupt')
    const hash = hex(hashRecordBytes(row.record).toBytes())
    return originals.some((item) => {
      const record = item.record as Uint8Array
      if (hex(hashRecordBytes(record).toBytes()) === hash) return true
      const body = Result.getOrThrow(decodeRecord(record)).body
      return body.type === 'ordinary' && body.previousHash.equals(signed.previousHash)
    })
  }
  const context = Effect.fnUntraced(function* () {
    const view = yield* input.current()
    const membershipId = yield* sql(() => hex(membership(view).toBytes()))
    yield* bound(yield* sql(read))
    const row = yield* sql(() => {
      input.db
        .prepare(`INSERT OR IGNORE INTO ${pairingTable}(id,session) VALUES(1,?)`)
        .run(randomBytes(16).toString('hex'))
      const stored = read()!
      if (stored.material && settled(stored, view)) {
        input.db
          .prepare(
            `UPDATE ${pairingTable} SET session=?,material=NULL,request_id=NULL,record=NULL WHERE id=1`
          )
          .run(randomBytes(16).toString('hex'))
        return read()!
      }
      return stored
    })
    return {
      workspaceId: input.workspaceId,
      genesisHash: hex(input.genesis.toBytes()),
      membershipId,
      ...(yield* sql(() => approverPins(view, row.session))),
      pairingSessionId: row.session
    }
  })
  /** The approving device and the checkpoint this session's handoff pinned: the latest one
   * this device verified when the session first handed off, retained so `activate` echoes it
   * even after a later checkpoint lands (formats-v1 §16.2). */
  const approverPins = (view: LedgerView, session: string) => {
    const checkpoint = Result.getOrThrow(latestVerifiedCheckpoint(view))
    input.db
      .prepare(`INSERT OR IGNORE INTO ${anchorTable}(session,position,hash) VALUES(?,?,?)`)
      .run(session, checkpoint.position, hex(checkpoint.hash.toBytes()))
    const anchor = input.db
      .prepare(`SELECT position,hash FROM ${anchorTable} WHERE session=?`)
      .get(session) as { position: number; hash: string } | undefined
    if (!anchor) throw failure('corrupt')
    return {
      approverDeviceId: hex(input.ledgerSigner.deviceId),
      approverSigningPublicKey: hex(input.ledgerSigner.keyBundle.signingPublicKey),
      checkpointPosition: Number(anchor.position),
      checkpointHash: anchor.hash
    }
  }
  const retireSuperseded = Effect.fnUntraced(function* (session: string) {
    yield* input.current()
    return yield* sql(() => {
      input.db.exec('BEGIN IMMEDIATE')
      try {
        const row = read()
        if (
          !row ||
          row.session !== session ||
          row.material !== null ||
          row.record !== null ||
          row.request_id !== null
        )
          throw failure('conflict')
        input.db.prepare(`INSERT OR IGNORE INTO ${retiredTable}(session) VALUES(?)`).run(session)
        input.db
          .prepare(`UPDATE ${pairingTable} SET session=? WHERE id=1 AND session=?`)
          .run(randomBytes(16).toString('hex'), session)
        input.db.exec('COMMIT')
      } catch (cause) {
        try {
          input.db.exec('ROLLBACK')
        } catch (cleanup) {
          throw failure(
            'storage',
            new AggregateError([cause, cleanup], 'pairing retirement and rollback failed', {
              cause
            })
          )
        }
        throw cause
      }
    })
  })
  const stage = Effect.fnUntraced(function* (response: LocalE2eePrepareResponse) {
    const parsed = LocalE2eePrepareResponseSchema.safeParse(response)
    if (!parsed.success) return yield* Effect.fail(failure('invalid-input'))
    const view = yield* input.current()
    const original = JSON.stringify(parsed.data)
    // A session holds one material: a different one is a conflict before any verification.
    yield* sql(() => {
      const row = read()
      if (!row || row.session !== parsed.data.pairingSessionId) throw failure('conflict')
      if (row.material && row.material !== original) throw failure('conflict')
    })
    yield* bound({
      session: parsed.data.pairingSessionId,
      material: original,
      request_id: null,
      record: null
    })
    return yield* sql(() => {
      const row = read()
      if (!row || row.session !== parsed.data.pairingSessionId) throw failure('conflict')
      if (row.material && row.material !== original) throw failure('conflict')
      const checked = check({ ...row, material: original }, view)
      input.db.prepare(`UPDATE ${pairingTable} SET material=? WHERE id=1`).run(original)
      return {
        pairingSessionId: row.session,
        protection: checked.value.protection,
        admitted: checked.admitted,
        deviceId: checked.value.deviceId
      }
    })
  })
  const approve = Effect.fnUntraced(function* (session: string) {
    const view = yield* input.current()
    const row = yield* sql(read)
    if (!row || row.session !== session) return yield* Effect.fail(failure('conflict'))
    yield* bound(row)
    const checked = yield* sql(() => check(row, view))
    if (checked.admitted) return null
    if (row.record && row.request_id)
      return {
        workspaceId: input.workspaceId,
        requestId: row.request_id,
        recordHex: hex(row.record),
        evidenceHex: checked.value.possessionEvidenceHex,
        credentialHash: checked.value.credentialHash
      } satisfies E2eeAppendRecordRequest
    if (row.record || row.request_id || !checked.proposal)
      return yield* Effect.fail(failure('corrupt'))
    const record = yield* signLedgerRecord(checked.proposal, input.ledgerSigner)
    const requestId = `local-device-${randomUUID()}`
    // FULL/WAL durability precedes the first HTTP call. A retry returns these
    // exact bytes, including when the original parent no longer is the tail.
    yield* sql(() =>
      input.db
        .prepare(`UPDATE ${pairingTable} SET request_id=?,record=? WHERE id=1`)
        .run(requestId, record)
    )
    return {
      workspaceId: input.workspaceId,
      requestId,
      recordHex: hex(record),
      evidenceHex: checked.value.possessionEvidenceHex,
      credentialHash: checked.value.credentialHash
    } satisfies E2eeAppendRecordRequest
  })
  const confirmed = Effect.fnUntraced(function* (session: string) {
    const view = yield* input.current()
    yield* bound(yield* sql(read))
    return yield* sql(() => {
      const row = read()
      if (!row || row.session !== session) throw failure('conflict')
      const checked = check(row, view)
      if (!checked.admitted) throw failure('invalid-input')
      if (row.record) {
        const hash = hex(hashRecordBytes(row.record).toBytes())
        const originals = input.db.prepare('SELECT record FROM records').all()
        if (
          !originals.some(
            (value) =>
              value.record instanceof Uint8Array &&
              hex(hashRecordBytes(value.record).toBytes()) === hash
          )
        )
          throw failure('local-evidence-conflict')
      }
      return {
        machineId: checked.value.machineId,
        pairingSessionId: row.session,
        genesisHash: hex(input.genesis.toBytes()),
        ...approverPins(view, row.session),
        machineDeviceId: checked.value.deviceId
      }
    })
  })
  const reset = Effect.fnUntraced(function* (resetId: string) {
    yield* input.current()
    yield* sql(() => {
      input.db.exec(
        `CREATE TABLE IF NOT EXISTS ${archivedTable}(reset_id TEXT PRIMARY KEY, session TEXT, material TEXT, request_id TEXT, record BLOB)`
      )
      input.db.exec('BEGIN IMMEDIATE')
      try {
        if (!input.db.prepare(`SELECT 1 FROM ${archivedTable} WHERE reset_id=?`).get(resetId)) {
          const row = read()
          input.db
            .prepare(`INSERT INTO ${archivedTable} VALUES(?,?,?,?,?)`)
            .run(
              resetId,
              row?.session ?? null,
              row?.material ?? null,
              row?.request_id ?? null,
              row?.record ?? null
            )
          input.db
            .prepare(
              `UPDATE ${pairingTable} SET session=?,material=NULL,request_id=NULL,record=NULL WHERE id=1`
            )
            .run(randomBytes(16).toString('hex'))
        }
        input.db.exec('COMMIT')
      } catch (cause) {
        input.db.exec('ROLLBACK')
        throw cause
      }
    })
  })
  return { context, retireSuperseded, stage, approve, confirmed, reset }
}
