import { deviceByTransportKey } from '@lody/e2ee-core/protocol'
import type { E2eeWorkspaceHistoryPage, E2eeWorkspaceHistoryRequest } from '@lody/cloud-api'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { Brand, Context, Effect, Layer, Ref, Result } from 'effect'
import {
  EpochPublisher,
  InstalledEpochKeys,
  LedgerSubmission,
  VerifiedLedger,
  WorkspaceControl
} from '@lody/e2ee-core'
import {
  Bytes,
  decodeRecord,
  isEpochPublication,
  type LedgerCommand
} from '@lody/e2ee-core/protocol'
import {
  BackendError,
  EpochCandidateStore,
  SubmissionJournal,
  EpochStagingStore,
  LedgerLog,
  LedgerLogError,
  KeyMailbox,
  LedgerSync,
  LocalStoreError
} from '@lody/e2ee-core/services'
import {
  sqliteEpochCandidateStore,
  sqliteSubmissionJournal
} from '@lody/e2ee-core/adapters/node-sqlite'
import {
  desktopE2eePorts,
  type DesktopE2eeCustody,
  type DesktopE2eeDevice
} from '../e2ee-custody.mjs'
import { WorkspaceScope } from '@lody/e2ee-core/services'
import { E2eeStagingCapacityError } from './e2ee-cloud-client.mjs'

export type DesktopE2eeManagementCommand =
  | { type: 'rotate' }
  | { type: 'revoke'; target: string; confirmedRecoveryOnly?: boolean }
  | { type: 'revokeAndRotate'; target: string }
  | { type: 'removeMember'; membershipId: string }
  | { type: 'setRole'; membershipId: string; role: 'admin' | 'member' | 'guest' }
  | { type: 'transferOwner'; membershipId: string }
  /** Tag 16: retire an active cloud machine (cloudDeviceId hex) and publish the next epoch. */
  | { type: 'revokeCloudMachine'; target: string }

export type DesktopE2eeManagementRemote = {
  log: LedgerLog['Service'] & {
    observe?: (point: { head: Bytes.RecordHash; length: number }) => Effect.Effect<void>
  }
  staging: (round?: string) => EpochStagingStore['Service']
  mailbox: () => KeyMailbox['Service']
  history: (
    request: E2eeWorkspaceHistoryRequest
  ) => Effect.Effect<E2eeWorkspaceHistoryPage, unknown>
}

export type DesktopE2eeManagementPorts = {
  log: LedgerLog['Service'] & {
    observe?: (point: { head: Bytes.RecordHash; length: number }) => Effect.Effect<void>
  }
  staging: (round?: string) => EpochStagingStore['Service']
  refresh: () => Effect.Effect<void, unknown>
  receive: () => Effect.Effect<void, unknown>
}

export type PersistedCheckpointProof = {
  readonly syncedLength: number
  readonly syncedHead: string
} & Brand.Brand<'PersistedCheckpointProof'>

const makePersistedCheckpointProof = Brand.nominal<PersistedCheckpointProof>()

/** Accounting only. An uncertain request always keeps its original round and bytes. */
export const makeRoundStaging = (
  db: DatabaseSync,
  remote: DesktopE2eeManagementPorts['staging'],
  nextRound = randomUUID
): EpochStagingStore['Service'] => {
  function sql<A>(work: () => A) {
    return Effect.try({
      try: work,
      catch: (cause) =>
        new BackendError({ service: 'EpochStagingRound', reason: 'unavailable', cause })
    })
  }
  const round = (id: string) =>
    sql(() => {
      db.exec(
        'CREATE TABLE IF NOT EXISTS epoch_staging_rounds(record_hash TEXT PRIMARY KEY, round TEXT NOT NULL)'
      )
      db.prepare('INSERT OR IGNORE INTO epoch_staging_rounds VALUES(?,?)').run(id, nextRound())
      return (
        db.prepare('SELECT round FROM epoch_staging_rounds WHERE record_hash=?').get(id) as {
          round: string
        }
      ).round
    })
  const staged = remote()
  return EpochStagingStore.of({
    ...staged,
    stageGroup: (group) =>
      Effect.gen(function* () {
        let selected = yield* round(group.recordHash)
        const first = yield* Effect.result(remote(selected).stageGroup(group))
        if (Result.isSuccess(first)) return undefined
        if (
          !(first.failure instanceof E2eeStagingCapacityError) ||
          first.failure.round !== selected
        )
          return yield* Effect.fail(first.failure)
        // Definite capacity refusal is the sole reason to advance accounting. No re-signing.
        selected = yield* sql(() => {
          db.prepare('UPDATE epoch_staging_rounds SET round=? WHERE record_hash=? AND round=?').run(
            nextRound(),
            group.recordHash,
            selected
          )
          return (
            db
              .prepare('SELECT round FROM epoch_staging_rounds WHERE record_hash=?')
              .get(group.recordHash) as { round: string }
          ).round
        })
        yield* remote(selected).stageGroup(group)
        return undefined
      }).pipe(
        Effect.mapError((error) =>
          error instanceof LocalStoreError
            ? new BackendError({ service: 'EpochStagingRound', reason: 'unavailable' })
            : error
        )
      )
  })
}

export const desktopManagementStores = (directory: string, device: DesktopE2eeDevice) => {
  const key = Buffer.from(device.publicKey.toBytes()).toString('hex')
  return Layer.mergeAll(
    sqliteEpochCandidateStore({
      path: join(directory, `epoch-candidates-${key}.sqlite`),
      mode: 'create-or-open'
    }),
    sqliteSubmissionJournal({ path: join(directory, `management-submission-${key}.sqlite`) })
  )
}

export const makeDesktopE2eeManagement = Effect.fnUntraced(function* (input: {
  directory: string
  stores: Context.Context<EpochCandidateStore | SubmissionJournal>
  db: DatabaseSync
  genesis: Bytes.GenesisHash
  device: DesktopE2eeDevice
  custody: DesktopE2eeCustody
  verified: VerifiedLedger['Service']
  installed: InstalledEpochKeys['Service']
  current: LedgerSync['Service']['current']
  ports: DesktopE2eeManagementPorts
}) {
  const identity = desktopE2eePorts(input.custody, input.device).pipe(
    Layer.provideMerge(Layer.succeed(WorkspaceScope, { genesis: input.genesis }))
  )
  const turnSync = yield* Ref.make<PersistedCheckpointProof | null>(null)
  const invalidateTurnSync = Ref.set(turnSync, null)
  const refreshIfNeeded = Effect.gen(function* () {
    const synced = yield* Ref.get(turnSync)
    if (synced !== null) {
      const local = yield* input.verified.current()
      if (
        local.length === synced.syncedLength &&
        Buffer.from(local.head.toBytes()).toString('hex') === synced.syncedHead
      )
        return synced
    }
    yield* input.ports.refresh()
    const local = yield* input.verified.current()
    const proof = makePersistedCheckpointProof({
      syncedLength: local.length,
      syncedHead: Buffer.from(local.head.toBytes()).toString('hex')
    })
    yield* Ref.set(turnSync, proof)
    return proof
  })
  const ports = Layer.mergeAll(
    identity,
    Layer.succeed(VerifiedLedger, input.verified),
    Layer.succeed(InstalledEpochKeys, input.installed),
    Layer.succeed(LedgerLog, input.ports.log),
    Layer.succeed(EpochStagingStore, makeRoundStaging(input.db, input.ports.staging)),
    Layer.succeed(LedgerSync, {
      current: input.current,
      refresh: () => refreshIfNeeded.pipe(Effect.andThen(input.current()))
    }),
    Layer.succeed(EpochCandidateStore, Context.get(input.stores, EpochCandidateStore)),
    Layer.succeed(SubmissionJournal, Context.get(input.stores, SubmissionJournal))
  ).pipe(Layer.provideMerge(identity))
  const syncedLog = Layer.succeed(LedgerLog, {
    ...input.ports.log,
    read: (anchor) =>
      input.ports.log.read(anchor).pipe(
        Effect.tap((value) =>
          Effect.gen(function* () {
            const local = yield* input.verified.current()
            if (
              local.length !== value.checkpoint.length ||
              !local.head.equals(value.checkpoint.head)
            )
              yield* invalidateTurnSync
            yield* refreshIfNeeded
          })
        ),
        Effect.mapError((cause) =>
          cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
        )
      ),
    ...(input.ports.log.readFrom
      ? {
          readFrom: (anchor: Bytes.GenesisHash, base: import('@lody/e2ee-core').LedgerView) =>
            Effect.gen(function* () {
              const synced = yield* Ref.get(turnSync)
              if (
                synced &&
                synced.syncedLength === base.length &&
                synced.syncedHead === Buffer.from(base.head.toBytes()).toString('hex') &&
                input.ports.log.observe
              ) {
                yield* input.ports.log.observe({ head: base.head, length: base.length })
                return { records: [], checkpoint: { head: base.head, length: base.length } }
              }
              const value = yield* input.ports.log.readFrom!(anchor, base)
              const local = yield* input.verified.current()
              if (
                local.length === value.checkpoint.length &&
                local.head.equals(value.checkpoint.head)
              )
                yield* Ref.set(
                  turnSync,
                  makePersistedCheckpointProof({
                    syncedLength: local.length,
                    syncedHead: Buffer.from(local.head.toBytes()).toString('hex')
                  })
                )
              else {
                yield* invalidateTurnSync
                yield* refreshIfNeeded
              }
              return value
            }).pipe(
              Effect.mapError((cause) =>
                cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
              )
            )
        }
      : {}),
    appendCas: (anchor, point, source, evidence) =>
      Effect.gen(function* () {
        yield* invalidateTurnSync
        yield* input.ports.log.appendCas(anchor, point, source, evidence)
        const local = yield* Effect.result(input.verified.current())
        if (Result.isSuccess(local) && local.success.length > point.length)
          yield* Ref.set(
            turnSync,
            makePersistedCheckpointProof({
              syncedLength: local.success.length,
              syncedHead: Buffer.from(local.success.head.toBytes()).toString('hex')
            })
          )
      })
  })
  const submission = LedgerSubmission.layer.pipe(Layer.provideMerge(Layer.merge(ports, syncedLog)))
  const services = yield* Layer.build(
    Layer.mergeAll(EpochPublisher.layer, WorkspaceControl.layer).pipe(
      Layer.provideMerge(submission)
    )
  )
  const publisher = Context.get(services, EpochPublisher),
    control = Context.get(services, WorkspaceControl)
  const journal = Context.get(services, LedgerSubmission)
  const finishRotation = Effect.fnUntraced(function* (
    start: boolean,
    revoking?: { readonly kind: 'device' | 'cloud'; readonly id: Bytes.DeviceId }
  ) {
    // Reception can repair a previously committed candidate before installation/ACK retry.
    yield* refreshIfNeeded
    if (start) {
      const currentView = yield* input.verified.current()
      const currentEpoch = currentView.inspectState().epoch.number
      if (Result.isFailure(yield* Effect.result(input.installed.check(currentEpoch)))) {
        yield* invalidateTurnSync
        const received = yield* Effect.result(input.ports.receive())
        if (
          Result.isFailure(received) &&
          Result.isFailure(yield* Effect.result(input.installed.check(currentEpoch)))
        )
          return yield* Effect.fail(received.failure)
      }
    } else {
      yield* invalidateTurnSync
      yield* Effect.result(input.ports.receive())
    }
    let result = yield* start
      ? revoking?.kind === 'device'
        ? publisher.publishRevokingDevice(revoking.id)
        : revoking?.kind === 'cloud'
          ? publisher.publishRevokingCloudMachine(revoking.id)
          : publisher.publish()
      : publisher.resume()
    if (!result) return null
    yield* refreshIfNeeded
    // A lost CAS leaves this device's staged envelope group behind. Core deletes it
    // only once a different commitment occupies the epoch; best effort, never
    // blocking the acknowledgement.
    if (result.outcome === 'Conflict') yield* Effect.ignore(publisher.cleanupStaged())
    yield* publisher.acknowledge(result)
    return result.outcome
  })
  return Effect.fnUntraced(function* (command: DesktopE2eeManagementCommand) {
    yield* invalidateTurnSync
    yield* refreshIfNeeded
    const entry = yield* journal.pending()
    if (entry.record) {
      const parsed = yield* Effect.fromResult(decodeRecord(entry.record))
      if (parsed.body.type === 'ordinary' && isEpochPublication(parsed.body.operation)) {
        const outcome = yield* finishRotation(false)
        if (
          command.type === 'rotate' ||
          outcome === 'Conflict' ||
          (command.type === 'revokeCloudMachine' &&
            parsed.body.operation.type === 'revokeCloudMachineAndPublishEpoch' &&
            Buffer.from(parsed.body.operation.target.toBytes()).toString('hex') === command.target)
        )
          return outcome
      } else {
        const result = yield* control.resume()
        if (result) {
          yield* control.acknowledge(result)
          if (
            result.outcome === 'Conflict' ||
            (command.type === 'revoke' &&
              parsed.body.type === 'ordinary' &&
              parsed.body.operation.type === 'revokeDevice' &&
              Buffer.from(parsed.body.operation.target.toBytes()).toString('hex') ===
                command.target) ||
            (command.type === 'removeMember' &&
              parsed.body.type === 'ordinary' &&
              parsed.body.operation.type === 'removeMember' &&
              Buffer.from(parsed.body.operation.membershipId.toBytes()).toString('hex') ===
                command.membershipId) ||
            (command.type === 'setRole' &&
              parsed.body.type === 'ordinary' &&
              parsed.body.operation.type === 'setRole' &&
              parsed.body.operation.role === command.role &&
              Buffer.from(parsed.body.operation.membershipId.toBytes()).toString('hex') ===
                command.membershipId) ||
            (command.type === 'transferOwner' &&
              parsed.body.type === 'ordinary' &&
              parsed.body.operation.type === 'transferOwner' &&
              Buffer.from(parsed.body.operation.successorMembershipId.toBytes()).toString('hex') ===
                command.membershipId)
          )
            return result.outcome
        }
      }
    }
    if (command.type === 'rotate') {
      const candidate = yield* Context.get(input.stores, EpochCandidateStore).active()
      if (candidate) {
        const outcome = yield* finishRotation(false)
        if (outcome !== 'Conflict') return outcome
        // No publication CAS was pending at entry. This explicit click may replace
        // a candidate proven obsolete by the genuine ledger, after its ACK.
      }
      const current = yield* input.verified.current()
      if (!current.inspectState().epoch.rotationRequired) return 'Committed'
      return yield* finishRotation(true)
    }
    if (command.type === 'revokeAndRotate') {
      yield* Effect.fromResult(
        Bytes.signingPublicKey(new Uint8Array(Buffer.from(command.target, 'hex')))
      )
      const state = (yield* input.verified.current()).inspectState()
      const entry = deviceByTransportKey(state, command.target)
      if (entry) return yield* finishRotation(true, { kind: 'device', id: entry.deviceId })
      return state.epoch.rotationRequired ? yield* finishRotation(true) : 'Committed'
    }
    if (command.type === 'revokeCloudMachine') {
      const target = yield* Effect.fromResult(
        Bytes.deviceId(new Uint8Array(Buffer.from(command.target, 'hex')))
      )
      const active = () =>
        Effect.map(input.verified.current(), (view) =>
          view.inspectState().cloudMachines.has(command.target as never)
        )
      if (yield* Context.get(input.stores, EpochCandidateStore).active()) {
        const outcome = yield* finishRotation(false)
        if (outcome === 'Conflict' || !(yield* active())) return outcome ?? 'Committed'
      }
      if (!(yield* active())) return 'Committed'
      return yield* finishRotation(true, { kind: 'cloud', id: target })
    }
    // Only rotate recovers an uncommitted candidate. Every independent command
    // still reconciles a pending CAS above using its exact signed original.
    if (command.type === 'revoke') {
      yield* Effect.fromResult(
        Bytes.signingPublicKey(new Uint8Array(Buffer.from(command.target, 'hex')))
      )
      const view = yield* input.verified.current()
      const entry = deviceByTransportKey(view.inspectState(), command.target)
      if (!entry) return 'Committed'
      const result = yield* control.execute({
        _tag: 'RevokeDevice',
        target: entry.deviceId,
        confirmedRecoveryOnly: command.confirmedRecoveryOnly === true
      })
      yield* control.acknowledge(result)
      return result.outcome
    }
    const membershipId = yield* Effect.fromResult(
      Bytes.membershipId(new Uint8Array(Buffer.from(command.membershipId, 'hex')))
    )
    const state = (yield* input.verified.current()).inspectState()
    const actorDevice = deviceByTransportKey(state, input.device.publicKey)
    const actor =
      actorDevice &&
      state.members.get(Buffer.from(actorDevice.membershipId.toBytes()).toString('hex'))
    const target = state.members.get(command.membershipId)
    if (
      actorDevice?.kind !== 'personal' ||
      !actor ||
      (command.type === 'setRole' || command.type === 'transferOwner'
        ? actor.role !== 'owner'
        : actor.role !== 'owner' && actor.role !== 'admin') ||
      target?.role === 'owner' ||
      (command.type === 'removeMember' && actor.role === 'admin' && target?.role === 'admin')
    )
      return yield* Effect.fail(new Error('e2ee_member_management_forbidden'))
    // Removal and role changes are already satisfied by a missing target; a transfer is not.
    if (command.type === 'transferOwner' && (!target || target.role === 'guest'))
      return yield* Effect.fail(new Error('e2ee_member_management_forbidden'))
    if (!target || (command.type === 'setRole' && target.role === command.role)) return 'Committed'
    if (command.type === 'removeMember' && !state.capabilities.includes(1)) {
      const declared = yield* control.execute({ _tag: 'DeclareCapabilities', capabilities: [1] })
      yield* control.acknowledge(declared)
      if (declared.outcome === 'Conflict') return declared.outcome
    }
    const intent: LedgerCommand =
      command.type === 'removeMember'
        ? { _tag: 'RemoveMember', membershipId }
        : command.type === 'transferOwner'
          ? { _tag: 'TransferOwner', successorMembershipId: membershipId }
          : { _tag: 'SetRole', membershipId, role: command.role }
    const result = yield* control.execute(intent)
    yield* control.acknowledge(result)
    return result.outcome
  }, Effect.ensuring(invalidateTurnSync))
})
