import type { LedgerJoin } from '@lody/e2ee-core'
import { deviceByTransportKey } from '@lody/e2ee-core/protocol'
import { verifyPersonalHistory } from '@lody/e2ee-client/history'
import {
  decodeCheckpointOriginBlob,
  encodeCheckpointOriginBlob,
  replayedMemberAdmission
} from '@lody/e2ee-client/checkpoint-join'
import { PersonalHostError } from '@lody/e2ee-client/errors'
import {
  decodeMemberKeyPackage,
  emailMemberRequestId,
  encodeMemberKeyPackage,
  memberCheckpointHolds,
  MemberOfferPinsSchema,
  memberOfferCheckpoint,
  MemberOfferSchema,
  signMemberOffer
} from '@lody/e2ee-client/member'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Effect, Result } from 'effect'
import { z } from 'zod'
import type { E2eeMemberOffer, E2eeWorkspaceHistoryPage } from '@lody/cloud-api'
import {
  Bytes,
  decodeRecord,
  deviceIdOf,
  hashRecordBytes,
  prepareMemberJoin,
  checkLedgerCommand,
  prepareLedgerCommand,
  signLedgerRecord,
  signDeviceCredentialBinding,
  verifyDeviceCredentialBinding,
  verifyLedgerEffect,
  type DeviceKeySigner,
  type LedgerView,
  type MemberAdmission
} from '@lody/e2ee-core/protocol'
import type { DesktopE2eeCustody } from '../e2ee-custody.mjs'
import { rememberDesktopE2eeFailure } from './e2ee-diagnostics.mjs'

const hex = (value: Uint8Array) => Buffer.from(value).toString('hex')
const raw = (value: string) => new Uint8Array(Buffer.from(value, 'hex'))
const ok = Result.getOrThrow
const fail = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code })
/** The joining device's Ed25519 transport key, which the device table and the
 * credential binding still name until phase 4. */
const requestTransportKey = (request: MemberAdmission) =>
  ok(Bytes.signingPublicKey(request.keyBundle.transportPublicKey))
/** The deviceId a member's join evidence names. */
const requestDeviceId = (request: MemberAdmission) => hex(deviceIdOf(request.keyBundle))
// One public format for desktop and the portable runtime.
export { decodeMemberKeyPackage, MemberOfferSchema }
function sql<A>(work: () => A): Effect.Effect<A, unknown> {
  return Effect.try({
    try: work,
    catch: (cause) => {
      rememberDesktopE2eeFailure('member-join', cause)
      return cause instanceof Error && 'code' in cause ? cause : fail('storage')
    }
  })
}

/** Shared fixed full-history verification, preserving the native host's public error vocabulary. */
export const verifyMemberHistory = Effect.fnUntraced(function* (
  offer: { workspaceId: string; genesisHash: string; genesisRecordHex: string },
  pages: readonly E2eeWorkspaceHistoryPage[]
) {
  return yield* verifyPersonalHistory(offer, pages).pipe(
    Effect.mapError((error) =>
      error instanceof PersonalHostError ? fail('invalid-ledger') : error
    )
  )
})

/** A join row retained from a v1 invitation: only what retiring it needs. */
const LegacyMemberOfferSchema = z
  .object({
    version: z.literal(1),
    workspaceId: z.string().min(1),
    token: z.string().regex(/^[0-9a-f]{64}$/)
  })
  .loose()
type JoinRow = {
  offer: string
  key_package: string | null
  history: string | null
  submitted: number
  request_mac: string | null
}
/** Account-bootstrap-owned native journal. Every public request is saved before it can leave the host. */
export function makeDesktopMemberJoins(input: { db: DatabaseSync; custody: DesktopE2eeCustody }) {
  const { db, custody } = input
  db.exec(
    'CREATE TABLE IF NOT EXISTS member_joins(workspace_id TEXT PRIMARY KEY,offer TEXT NOT NULL,key_package TEXT,history TEXT,submitted INTEGER NOT NULL DEFAULT 1,request_mac TEXT); CREATE TABLE IF NOT EXISTS member_join_checkpoints(workspace_id TEXT PRIMARY KEY,origin BLOB NOT NULL); CREATE TABLE IF NOT EXISTS member_join_upgrade_halts(workspace_id TEXT PRIMARY KEY,halted_at INTEGER NOT NULL)'
  )
  const columns = new Set(
    (
      db.prepare('PRAGMA table_info(member_joins)').all() as Array<{
        name: string
      }>
    ).map((column) => column.name)
  )
  if (!columns.has('submitted')) {
    db.exec('ALTER TABLE member_joins ADD COLUMN submitted INTEGER NOT NULL DEFAULT 1')
  }
  if (!columns.has('request_mac')) {
    db.exec('ALTER TABLE member_joins ADD COLUMN request_mac TEXT')
  }
  const rowFor = (id: string) =>
    db.prepare('SELECT * FROM member_joins WHERE workspace_id=?').get(id) as JoinRow | undefined
  const checkpointRowFor = (id: string) =>
    db.prepare('SELECT origin FROM member_join_checkpoints WHERE workspace_id=?').get(id) as
      | { origin: Uint8Array }
      | undefined
  const isAccepted = (id: string, row: JoinRow | undefined) =>
    Boolean(row?.history || checkpointRowFor(id))
  /** The unaccepted join of a workspace. A row saved from a v1 invitation can never be
   * admitted; it is reported as `legacy`, with its exact original, so a new invitation
   * can retire it. Joining itself only accepts v2 offers. */
  const pending = (workspaceId: string) =>
    sql(() => {
      const row = rowFor(workspaceId)
      if (!row || isAccepted(workspaceId, row)) return null
      const value: unknown = JSON.parse(row.offer)
      const current = MemberOfferSchema.safeParse(value)
      if (current.success)
        return {
          offer: current.data,
          keyPackageHex: row.key_package,
          ...(row.request_mac ? { requestMac: row.request_mac } : {}),
          submitted: row.submitted !== 0,
          legacy: false as const
        }
      LegacyMemberOfferSchema.parse(value)
      return {
        offer: value as E2eeMemberOffer,
        keyPackageHex: row.key_package,
        ...(row.request_mac ? { requestMac: row.request_mac } : {}),
        submitted: row.submitted !== 0,
        legacy: true as const
      }
    })
  const origin = Effect.fnUntraced(function* (workspaceId: string) {
    const row = yield* sql(() => rowFor(workspaceId))
    const checkpointRow = yield* sql(() => checkpointRowFor(workspaceId))
    if ((!row?.history && !checkpointRow) || !row?.key_package)
      return yield* Effect.fail(fail('missing-binding'))
    // Reopening depends only on the retained genesis pins, so a join retained before
    // invitations were signed (or with fields this version does not know) still opens.
    const offer = yield* sql(() => MemberOfferPinsSchema.parse(JSON.parse(row.offer)))
    const genesis = ok(Bytes.genesisHash(raw(offer.genesisHash)))
    let view: LedgerView
    let historyPages: E2eeWorkspaceHistoryPage[] | undefined
    let checkpointOrigin: LedgerJoin | undefined
    if (checkpointRow) {
      checkpointOrigin = yield* decodeCheckpointOriginBlob(
        genesis,
        new Uint8Array(checkpointRow.origin)
      ).pipe(Effect.mapError(() => fail('corrupt')))
      view = checkpointOrigin.view
    } else {
      historyPages = yield* sql(() => JSON.parse(row.history!) as E2eeWorkspaceHistoryPage[])
      view = yield* verifyMemberHistory(offer, historyPages)
    }
    const proof = yield* sql(() => decodeMemberKeyPackage(row.key_package!))
    const device = yield* custody.openDevice(genesis)
    const own = deviceByTransportKey(view.inspectState(), device.publicKey)
    const member = own && view.inspectState().members.get(hex(own.membershipId.toBytes()))
    if (
      !own ||
      own.kind !== 'personal' ||
      !member ||
      !member.userId.equals(proof.request.userId) ||
      !device.publicKey.equals(requestTransportKey(proof.request)) ||
      hex(device.deviceId) !== requestDeviceId(proof.request) ||
      hex(own.deviceId.toBytes()) !== hex(device.deviceId)
    )
      return yield* Effect.fail(fail('invalid-ledger'))
    const credential = yield* custody.deviceCredential(genesis, device.deviceId)
    if (createHash('sha256').update(raw(credential)).digest('hex') !== proof.credentialHash)
      return yield* Effect.fail(fail('corrupt'))
    return {
      genesisHash: offer.genesisHash,
      record: raw(offer.genesisRecordHex),
      epochBlob: null,
      invitation: undefined,
      ...(historyPages ? { historyPages } : {}),
      ...(checkpointOrigin ? { checkpointOrigin } : {})
    }
  })
  return {
    pending,
    retire: (expected: { offer: { workspaceId: string }; keyPackageHex: string | null }) =>
      sql(() => {
        const row = rowFor(expected.offer.workspaceId)
        if (
          !row ||
          isAccepted(expected.offer.workspaceId, row) ||
          row.offer !== JSON.stringify(expected.offer) ||
          row.key_package !== expected.keyPackageHex
        )
          throw fail('conflict')
        db.prepare('DELETE FROM member_joins WHERE workspace_id=?').run(expected.offer.workspaceId)
      }),
    has: (workspaceId: string) => sql(() => isAccepted(workspaceId, rowFor(workspaceId))),
    /** The request id of this account's accepted (verified-history) join, else null. */
    accepted: (workspaceId: string) =>
      sql(() => {
        const row = rowFor(workspaceId)
        if (!isAccepted(workspaceId, row) || !row?.key_package) return null
        return hex(decodeMemberKeyPackage(row.key_package).request.requestId.toBytes())
      }),
    markSubmitted: (workspaceId: string, keyPackageHex: string) =>
      sql(() => {
        db.prepare(
          'UPDATE member_joins SET submitted=1 WHERE workspace_id=? AND key_package=?'
        ).run(workspaceId, keyPackageHex)
      }),
    recordRequestMac: (workspaceId: string, keyPackageHex: string, requestMac: string) =>
      sql(() => {
        db.prepare(
          'UPDATE member_joins SET request_mac=? WHERE workspace_id=? AND key_package=? AND request_mac IS NULL'
        ).run(requestMac, workspaceId, keyPackageHex)
      }),
    prepare: Effect.fnUntraced(function* (source: E2eeMemberOffer, userId: Bytes.UserId) {
      const parsed = yield* sql(() => MemberOfferSchema.parse(source))
      const genesisRecordHex = parsed.genesisRecordHex
      if (genesisRecordHex === undefined) return yield* Effect.fail(fail('invalid-input'))
      const offer = { ...parsed, genesisRecordHex }
      const genesis = ok(Bytes.genesisHash(raw(offer.genesisHash)))
      if (
        custody.protection !== 'os-keystore' ||
        hex(hashRecordBytes(raw(offer.genesisRecordHex)).toBytes()) !== offer.genesisHash
      )
        return yield* Effect.fail(fail('invalid-input'))
      yield* verifyLedgerEffect({
        anchor: genesis,
        records: [raw(offer.genesisRecordHex)],
        checkpoint: { length: 1, head: ok(Bytes.recordHash(raw(offer.genesisHash))) }
      })
      const encoded = JSON.stringify(offer)
      const row = yield* sql(() => {
        const old = rowFor(offer.workspaceId)
        if (old && old.offer !== encoded) throw fail('conflict')
        db.prepare(
          'INSERT OR IGNORE INTO member_joins(workspace_id,offer,submitted) VALUES(?,?,0)'
        ).run(offer.workspaceId, encoded)
        return rowFor(offer.workspaceId)!
      })
      if (row.key_package) return { offer, keyPackageHex: row.key_package }
      const device = yield* custody.createDevice(genesis)
      const credential = yield* custody.prepareDeviceCredential(genesis, device.deviceId)
      const { request, evidence } = yield* prepareMemberJoin({
        genesis,
        // An email invitation admits one membership: its id comes from the token alone.
        requestId: ok(
          Bytes.requestId(
            offer.mode === 'email'
              ? raw(emailMemberRequestId(offer.workspaceId, offer.token))
              : randomBytes(16)
          )
        ),
        userId,
        expiresAt: offer.expiresAt,
        signer: device.ledgerSigner
      })
      const binding = yield* signDeviceCredentialBinding({
        genesis,
        pairingSessionId: request.requestId.toBytes(),
        credentialHash: raw(credential.credentialHash),
        signer: device.ledgerSigner
      })
      const keyPackageHex = encodeMemberKeyPackage({
        evidence,
        credentialHash: credential.credentialHash,
        bindingSignature: binding
      })
      yield* sql(() => {
        db.prepare(
          'UPDATE member_joins SET key_package=? WHERE workspace_id=? AND key_package IS NULL'
        ).run(keyPackageHex, offer.workspaceId)
        if (rowFor(offer.workspaceId)?.key_package !== keyPackageHex) throw fail('corrupt')
      })
      return { offer, keyPackageHex }
    }),
    accept: Effect.fnUntraced(function* (
      workspaceId: string,
      pages: readonly E2eeWorkspaceHistoryPage[]
    ) {
      const row = yield* sql(() => rowFor(workspaceId))
      if (!row?.key_package) return yield* Effect.fail(fail('missing-binding'))
      // Store only a fully verified, self-admitting endpoint. Existing originals remain immutable.
      const offer = yield* sql(() => MemberOfferPinsSchema.parse(JSON.parse(row.offer)))
      const invitation = MemberOfferSchema.safeParse(JSON.parse(row.offer))
      const view = yield* verifyMemberHistory(offer, pages)
      // The history must hold the checkpoint the inviter vouched for in the link.
      if (!invitation.success || !memberCheckpointHolds(view, invitation.data))
        return yield* Effect.fail(fail('invalid-ledger'))
      const proof = yield* sql(() => decodeMemberKeyPackage(row.key_package!))
      const own = deviceByTransportKey(
        view.inspectState(),
        proof.request.keyBundle.transportPublicKey
      )
      const member = own && view.inspectState().members.get(hex(own.membershipId.toBytes()))
      if (
        !own ||
        own.kind !== 'personal' ||
        !member?.userId.equals(proof.request.userId) ||
        hex(own.deviceId.toBytes()) !== requestDeviceId(proof.request)
      )
        return yield* Effect.fail(fail('invalid-ledger'))
      yield* sql(() => {
        if (row.history || checkpointRowFor(workspaceId)) return
        db.prepare(
          'UPDATE member_joins SET history=? WHERE workspace_id=? AND history IS NULL'
        ).run(JSON.stringify(pages), workspaceId)
      })
      yield* origin(workspaceId)
      return undefined
    }),
    acceptCheckpoint: Effect.fnUntraced(function* (
      workspaceId: string,
      joined: LedgerJoin,
      options?: { readonly requireReplayedAdmission?: boolean }
    ) {
      const row = yield* sql(() => rowFor(workspaceId))
      if (!row?.key_package) return yield* Effect.fail(fail('missing-binding'))
      const offer = yield* sql(() => MemberOfferPinsSchema.parse(JSON.parse(row.offer)))
      const invitation = MemberOfferSchema.safeParse(JSON.parse(row.offer))
      const genesis = ok(Bytes.genesisHash(raw(offer.genesisHash)))
      const blob = encodeCheckpointOriginBlob(joined.origin)
      const verified = yield* decodeCheckpointOriginBlob(genesis, blob).pipe(
        Effect.mapError(() => fail('invalid-ledger'))
      )
      if (
        !invitation.success ||
        (invitation.data.mode !== 'email' && !memberCheckpointHolds(verified.view, invitation.data))
      )
        return yield* Effect.fail(fail('invalid-ledger'))
      const proof = yield* sql(() => decodeMemberKeyPackage(row.key_package!))
      if (
        options?.requireReplayedAdmission &&
        !replayedMemberAdmission(verified, {
          requestId: proof.request.requestId,
          userId: proof.request.userId,
          controlPublicKey: proof.request.keyBundle.controlPublicKey,
          signingPublicKey: proof.request.keyBundle.signingPublicKey,
          encryptionPublicKey: proof.request.keyBundle.encryptionPublicKey,
          transportPublicKey: proof.request.keyBundle.transportPublicKey
        })
      )
        return yield* Effect.fail(fail('invalid-ledger'))
      const own = deviceByTransportKey(
        verified.view.inspectState(),
        proof.request.keyBundle.transportPublicKey
      )
      const member =
        own && verified.view.inspectState().members.get(hex(own.membershipId.toBytes()))
      if (
        !own ||
        own.kind !== 'personal' ||
        !member?.userId.equals(proof.request.userId) ||
        hex(own.deviceId.toBytes()) !== requestDeviceId(proof.request)
      )
        return yield* Effect.fail(fail('invalid-ledger'))
      yield* sql(() => {
        if (row.history || checkpointRowFor(workspaceId)) return
        db.prepare(
          'INSERT OR IGNORE INTO member_join_checkpoints(workspace_id,origin) VALUES(?,?)'
        ).run(workspaceId, blob)
      })
      yield* origin(workspaceId)
      return undefined
    }),
    isUpgradeHalted: (workspaceId: string) =>
      sql(() =>
        Boolean(
          db
            .prepare('SELECT 1 FROM member_join_upgrade_halts WHERE workspace_id=?')
            .get(workspaceId)
        )
      ),
    recordUpgradeHalt: (workspaceId: string) =>
      sql(() => {
        db.prepare(
          'INSERT OR IGNORE INTO member_join_upgrade_halts(workspace_id,halted_at) VALUES(?,?)'
        ).run(workspaceId, Date.now())
      }),
    origin
  }
}

/** Runtime-owned approval journal, shared with the existing serialized ledger owner. */
export function makeDesktopMemberApprovals(input: {
  db: DatabaseSync
  workspaceId: string
  genesis: Bytes.GenesisHash
  genesisRecord: Uint8Array
  /** Ed25519 transport key that finds this device in the verified state. */
  signer: { readonly publicKey: Bytes.SigningPublicKey }
  /** Post-quantum signer of admission records. */
  ledgerSigner: DeviceKeySigner
  current: () => Effect.Effect<LedgerView, unknown>
}) {
  const { db } = input
  const selfDeviceId = ok(Bytes.deviceId(input.ledgerSigner.deviceId))
  db.exec(
    'CREATE TABLE IF NOT EXISTS member_admissions(submission_id TEXT PRIMARY KEY,request_id TEXT NOT NULL,key_package TEXT NOT NULL,record BLOB NOT NULL); CREATE INDEX IF NOT EXISTS member_admissions_by_request ON member_admissions(request_id)'
  )
  db.exec(
    'CREATE TABLE IF NOT EXISTS member_previews(request_id TEXT PRIMARY KEY,key_package TEXT NOT NULL)'
  )
  return {
    inspect: Effect.fnUntraced(function* (keyPackageHex: string) {
      const proof = yield* sql(() => decodeMemberKeyPackage(keyPackageHex))
      const view = yield* input.current()
      yield* Effect.fromResult(
        verifyDeviceCredentialBinding(
          {
            genesis: input.genesis,
            pairingSessionId: proof.request.requestId.toBytes(),
            deviceId: ok(Bytes.deviceId(deviceIdOf(proof.request.keyBundle))),
            credentialHash: raw(proof.credentialHash)
          },
          proof.request.keyBundle.signingPublicKey,
          raw(proof.bindingSignature)
        )
      )
      if (!proof.genesis.equals(input.genesis)) return yield* Effect.fail(fail('conflict'))
      if (!deviceByTransportKey(view.inspectState(), proof.request.keyBundle.transportPublicKey))
        yield* Effect.fromResult(
          checkLedgerCommand(view, selfDeviceId, {
            _tag: 'AdmitMember',
            membershipId: ok(Bytes.membershipId(proof.request.requestId.toBytes())),
            request: proof.request
          })
        )
      yield* sql(() => {
        const id = hex(proof.request.requestId.toBytes())
        db.prepare('INSERT OR IGNORE INTO member_previews(request_id,key_package) VALUES(?,?)').run(
          id,
          keyPackageHex
        )
        if (
          db.prepare('SELECT key_package FROM member_previews WHERE request_id=?').get(id)
            ?.key_package !== keyPackageHex
        )
          throw fail('conflict')
      })
    }),
    offer: Effect.fnUntraced(function* (mode: 'email' | 'link', expiresAt: number) {
      const view = yield* input.current()
      const device = deviceByTransportKey(view.inspectState(), input.signer.publicKey)
      const member = device && view.inspectState().members.get(hex(device.membershipId.toBytes()))
      if (device?.kind !== 'personal' || !member || !['owner', 'admin'].includes(member.role))
        return yield* Effect.fail(fail('unauthorized'))
      return yield* signMemberOffer(
        {
          version: 2 as const,
          workspaceId: input.workspaceId,
          genesisHash: hex(input.genesis.toBytes()),
          genesisRecordHex: hex(input.genesisRecord),
          endorser: hex(input.ledgerSigner.deviceId),
          token: randomBytes(32).toString('hex'),
          mode,
          expiresAt,
          ...memberOfferCheckpoint(view)
        },
        input.ledgerSigner
      )
    }),
    /** `committed`: this request is already an active member in the verified ledger. `open`:
     * the last admission signed here for it may still be appended (the ledger holds nothing
     * after its parent). */
    admission: Effect.fnUntraced(function* (requestId: string) {
      const view = yield* input.current()
      if (view.inspectState().members.has(requestId)) return 'committed' as const
      const last = yield* sql(() =>
        db
          .prepare(
            'SELECT record FROM member_admissions WHERE request_id=? ORDER BY rowid DESC LIMIT 1'
          )
          .get(requestId)
      )
      if (!last) return 'none' as const
      if (!(last.record instanceof Uint8Array)) return yield* Effect.fail(fail('corrupt'))
      const { body } = ok(decodeRecord(last.record))
      return body.type === 'ordinary' && view.head.equals(body.previousHash)
        ? ('open' as const)
        : ('none' as const)
    }),
    /** Unattended automatic admission is disabled; explicit approval only. */
    prepare: Effect.fnUntraced(function* (
      keyPackageHex: string,
      automatic?: { offer: unknown; now: number }
    ) {
      if (automatic) return yield* Effect.fail(fail('invalid-input'))
      const proof = yield* sql(() => decodeMemberKeyPackage(keyPackageHex))
      const requestId = hex(proof.request.requestId.toBytes())
      yield* Effect.fromResult(
        verifyDeviceCredentialBinding(
          {
            genesis: input.genesis,
            pairingSessionId: proof.request.requestId.toBytes(),
            deviceId: ok(Bytes.deviceId(deviceIdOf(proof.request.keyBundle))),
            credentialHash: raw(proof.credentialHash)
          },
          proof.request.keyBundle.signingPublicKey,
          raw(proof.bindingSignature)
        )
      )
      const view = yield* input.current()
      if (!proof.genesis.equals(input.genesis)) return yield* Effect.fail(fail('conflict'))
      const admitted = deviceByTransportKey(
        view.inspectState(),
        proof.request.keyBundle.transportPublicKey
      )
      if (admitted) {
        const member = view.inspectState().members.get(hex(admitted.membershipId.toBytes()))
        if (
          !member?.userId.equals(proof.request.userId) ||
          hex(admitted.deviceId.toBytes()) !== requestDeviceId(proof.request)
        )
          return yield* Effect.fail(fail('conflict'))
        return null
      }
      // Only the package this approver listed and showed for this request may be signed.
      yield* sql(() => {
        if (
          db.prepare('SELECT key_package FROM member_previews WHERE request_id=?').get(requestId)
            ?.key_package !== keyPackageHex
        )
          throw fail('conflict')
      })
      const previous = yield* sql(() =>
        db
          .prepare('SELECT * FROM member_admissions WHERE request_id=? ORDER BY rowid DESC LIMIT 1')
          .get(requestId)
      )
      if (previous) {
        if (previous.key_package !== keyPackageHex || !(previous.record instanceof Uint8Array))
          return yield* Effect.fail(fail('conflict'))
        const signed = ok(decodeRecord(previous.record))
        if (signed.body.type !== 'ordinary') return yield* Effect.fail(fail('corrupt'))
        const oldParent = signed.body.previousHash
        const oldHash = hashRecordBytes(previous.record)
        const disposition = yield* sql(() => {
          let occupied = false
          for (const row of db
            .prepare('SELECT record FROM records WHERE position < ?')
            .all(view.length)) {
            if (!(row.record instanceof Uint8Array)) throw fail('corrupt')
            if (hashRecordBytes(row.record).equals(oldHash)) return 'committed'
            const body = ok(decodeRecord(row.record)).body
            if (body.type === 'ordinary' && body.previousHash.equals(oldParent)) occupied = true
          }
          return occupied ? 'lost' : 'unknown'
        })
        if (disposition === 'committed') return yield* Effect.fail(fail('unauthorized'))
        if (disposition === 'unknown')
          return {
            workspaceId: input.workspaceId,
            requestId: String(previous.submission_id),
            recordHex: hex(previous.record),
            evidenceHex: hex(proof.evidence),
            credentialHash: proof.credentialHash
          }
        // Only this new approval invocation, after verified competing bytes, may
        // prepare another parent. Every prior submission remains in the journal.
      }
      const proposal = yield* Effect.fromResult(
        prepareLedgerCommand(view, selfDeviceId, {
          _tag: 'AdmitMember',
          membershipId: ok(Bytes.membershipId(proof.request.requestId.toBytes())),
          request: proof.request
        })
      )
      const record = yield* signLedgerRecord(proposal, input.ledgerSigner)
      const submissionId = `member-${randomUUID()}`
      yield* sql(() =>
        db
          .prepare(
            'INSERT INTO member_admissions(request_id,key_package,submission_id,record) VALUES(?,?,?,?)'
          )
          .run(requestId, keyPackageHex, submissionId, record)
      )
      return {
        workspaceId: input.workspaceId,
        requestId: submissionId,
        recordHex: hex(record),
        evidenceHex: hex(proof.evidence),
        credentialHash: proof.credentialHash
      }
    })
  }
}
