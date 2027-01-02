import {
  deviceByTransportKey,
  deviceIdHex,
  deviceIdOf,
  hasVerifiedRecordHash,
  isEpochPublication,
  transportKeyHex,
  type DeviceIdHex
} from '@lody/e2ee-core/protocol'
import {
  makeLazyMachineSharingHost,
  MachineSharingError,
  type SharingRemote
} from '@lody/e2ee-machine-sharing'
import { openSqliteMachineSharingStore } from '@lody/e2ee-machine-sharing/sqlite'
import { makeDesktopRemotePairing } from './e2ee-remote-pairing.mjs'
import { EpochCandidateStore, SubmissionJournal } from '@lody/e2ee-core/services'
import {
  desktopManagementStores,
  makeDesktopE2eeManagement,
  type DesktopE2eeManagementCommand,
  type DesktopE2eeManagementRemote
} from './e2ee-management.mjs'
import type { E2eeManagementFeed } from './e2ee-cloud-client.mjs'
import { makeDesktopKeyMaintenance } from './e2ee-key-maintenance.mjs'
import { rememberDesktopE2eeFailure } from './e2ee-diagnostics.mjs'
import { randomUUID } from 'node:crypto'
import { makeDesktopPersonalPairing } from './e2ee-personal-pairing.mjs'
import { makeDesktopMemberApprovals, verifyMemberHistory } from './e2ee-member-join.mjs'
import { makeDesktopLocalPairing } from './e2ee-local-pairing.mjs'
import type { LocalE2eePrepareResponseV2 as LocalE2eePrepareResponse } from '@lody/shared/e2ee-local-pairing'
import { mkdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context, Data, Deferred, Effect, Exit, Layer, Result, Scope, Semaphore } from 'effect'
import {
  EngineKeyringSync,
  type EngineKeyringReport,
  KeyDistributor,
  KeyReceiver,
  KeyRepair,
  InstalledEpochHistory,
  InstalledEpochKeys,
  InstalledKeyError,
  LedgerFeed,
  VerifiedLedger,
  upgradeHaltOf,
  abandonWorkspaceRecovery,
  makeWorkspaceRecovery,
  type WorkspaceRecoveryInput
} from '@lody/e2ee-core'
import {
  epochHistoryPacket,
  Bytes,
  ContentError,
  LedgerError,
  decodeRecord,
  inspectContentFrame,
  exportVerifiedState,
  hashRecordBytes,
  historicalDeviceIdentity,
  ledgerStateDigest,
  checkLedgerCommand,
  hasVerifiedTip,
  restoreVerifiedState,
  getCommittedEpochStagingKey,
  verifyLedgerEffect,
  extendLedgerEffect,
  signExecutionIntent,
  signForkClaimResolution,
  signWriterPrefix,
  type RetainedLedgerState
} from '@lody/e2ee-core/protocol'
import {
  DeviceIdentity,
  EngineKeyringSink,
  EngineKeyringSinkError,
  EpochPublicationSource,
  EpochStagingStore,
  KeyMailbox,
  InstalledKeyStore,
  LedgerFeedStore,
  LedgerFeedInvalidation,
  LedgerPinStore,
  LedgerViewSource,
  LedgerViewSourceError,
  LocalStoreError,
  WorkspaceScope
} from '@lody/e2ee-core/services'
import {
  sqliteDeliveryOutbox,
  sqliteDistributionJournal,
  sqliteReceiveJournal,
  sqliteRepairJournal,
  sqliteInstalledKeyStore,
  sqliteLedgerFeedStore,
  sqliteLedgerPinStore
} from '@lody/e2ee-core/adapters/node-sqlite'
import type { E2eeWorkspaceRuntime, E2eeContentSeal, E2eeContentOpen } from '@lody/platform'
import {
  makeStreamsUpdateBinding,
  makeRealtimeContentBinding
} from '@lody/e2ee-core/adapters/loro-streams'
import { makeE2eeRpcNative, E2eeRpcOriginals } from '@lody/loro-streams-rpc/e2ee-native'
import type { E2eeIntentSigningRequest, E2eeSignedIntent } from '@lody/loro-streams-rpc/e2ee-client'
import { makeDesktopIrohClient, type DesktopIrohClient } from './e2ee-iroh.mjs'
import type { IrohNative } from '@lody/iroh-native'
import type { E2eeDispatchInput } from '@lody/shared/e2ee-rpc'
import {
  E2EE_INTENT_KIND,
  encodeE2eeIntentRecord,
  permissionResponseSubject,
  scheduleDeclarationSubject
} from '@lody/shared/e2ee-execution-intent'
import type { ScheduleDocument } from '@lody/shared'
import { encryptedContentRoom } from '@lody/shared/workspace-streams-content'
import { E2EE_HISTORY_MAX_PAGE_RECORDS } from '@lody/cloud-api'
type E2eeWorkspaceHistoryPage = Parameters<E2eeWorkspaceRuntime['ingestLedgerRecords']>[1]
import type { E2eeRuntimeLedgerView, E2eeRuntimeStatus } from '@lody/platform'
import { originalAccountAdmission } from '@lody/e2ee-client/account-pairing'
import { desktopE2eePorts, type DesktopE2eeCustody } from '../e2ee-custody.mjs'
import type { makeDesktopE2eeBootstrap } from './e2ee-bootstrap.mjs'

/** Stable host failures: IPC callers never receive native errors or their raw causes. */
export class DesktopE2eeRuntimeError extends Data.TaggedError('DesktopE2eeRuntimeError')<{
  readonly code:
    | 'restart-required'
    | 'local-history-recovery-required'
    | 'trusted-pin-unavailable'
    | 'local-data-incompatible'
    | 'closed'
    | 'invalid-input'
    | 'corrupt'
    | 'snapshot-history-required'
    | 'key-update-required'
    | 'key-pending'
    | 'local-evidence-conflict'
    | 'storage'
    | 'rotation_candidate_unavailable'
    | 'management_unauthorized'
    | 'management_operator_required'
    | 'management_pending'
    | 'management_retry'
    | 'self_service_rate_limited'
    | 'workspace_transfer_active_subscription'
    | 'workspace_transfer_payment_required'
    | 'machine_not_owned'
    | 'machine_not_shared'
    | 'sharing_conflict'
    | 'sharing_unavailable'
    | 'sharing_invalid'
    | 'sharing_storage'
    | 'invalid-ledger'
    | 'member_removed'
    | 'member_invitation_invalid'
    | 'member_invitation_endorser_ineligible'
    | 'member_invitation_expired'
    | 'member_invitation_mismatch'
    | 'member_invitation_used'
    | 'device_revoked'
    | 'missing-binding'
    | 'conflict'
    | 'upgrade-required'
  readonly retryAt?: number
}> {}
const fail = (code: DesktopE2eeRuntimeError['code'], retryAt?: number) =>
  new DesktopE2eeRuntimeError(retryAt !== undefined ? { code, retryAt } : { code })
function selfServiceRateLimit(error: unknown): { retryAt?: number } | null {
  let node: unknown = error
  for (let depth = 0; depth < 8 && node && typeof node === 'object'; depth++) {
    const record = node as {
      kind?: unknown
      reason?: unknown
      code?: unknown
      retryAt?: unknown
      cause?: unknown
    }
    if (
      record.kind === 'self-service-rate-limited' ||
      record.reason === 'self-service-rate-limited' ||
      record.code === 'self_service_rate_limited' ||
      record.code === 'e2ee_self_service_rate_limited'
    ) {
      const retryAt =
        typeof record.retryAt === 'number' &&
        Number.isSafeInteger(record.retryAt) &&
        record.retryAt >= 0
          ? record.retryAt
          : undefined
      return retryAt !== undefined ? { retryAt } : {}
    }
    node = record.cause
  }
  return null
}
const pinFailure = (error: LocalStoreError) =>
  error.store === 'LedgerPinStore' && error.reason === 'corrupt'
    ? fail('trusted-pin-unavailable')
    : error
const historyFailure = (error: unknown) =>
  error instanceof LedgerError &&
  !['native-unavailable', 'upgrade-required', 'unknown-version', 'unknown-operation'].includes(
    error.code
  )
    ? fail('local-history-recovery-required')
    : error
/** How far ahead of this device's verified epoch an unverified frame may point and still
 * be treated as ledger lag (Streams faster than the ledger feed) rather than forgery. */
const LEDGER_LOOKAHEAD_EPOCHS = 4
/** At most this many other members' machines are warmed when a workspace opens. */
const SHARING_PREWARM_LIMIT = 16
/** A frame the ledger has not caught up with yet: a bounded future epoch, or an author the
 * current epoch does not know (`unauthorized` at an epoch the ledger already holds). */
const ledgerLag = (code: string, epoch: number, current: number) =>
  epoch <= current + LEDGER_LOOKAHEAD_EPOCHS &&
  (epoch > current || (epoch === current && code === 'unauthorized'))
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
type KeyRoundMode = 'full' | 'supply' | 'receive' | 'distribute' | 'receive-preview'
const unhex = (value: string) => {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(value)) throw fail('invalid-input')
  return new Uint8Array(Buffer.from(value, 'hex'))
}
function sql<A>(work: () => A) {
  return Effect.try({
    try: work,
    catch: (error) => {
      rememberDesktopE2eeFailure('runtime-sql', error)
      return error instanceof DesktopE2eeRuntimeError
        ? error
        : fail(
            error instanceof Error &&
              'code' in error &&
              typeof error.code === 'string' &&
              (/^(?:SQLITE_CORRUPT(?:_.*)?|SQLITE_NOTADB)$/.test(error.code) ||
                (error.code === 'ERR_SQLITE_ERROR' &&
                  'errcode' in error &&
                  typeof error.errcode === 'number' &&
                  [11, 26].includes(error.errcode & 0xff)))
              ? 'local-history-recovery-required'
              : 'storage'
          )
    }
  })
}
const boundary = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  work.pipe(
    Effect.mapError((error) => {
      if (error instanceof DesktopE2eeRuntimeError) return error
      const rateLimited = selfServiceRateLimit(error)
      if (rateLimited) return fail('self_service_rate_limited', rateLimited.retryAt)
      if (error instanceof MachineSharingError) return fail(error.code)
      if (error instanceof LocalStoreError && error.reason === 'incompatible')
        return fail('local-data-incompatible')
      if (error instanceof Error && error.message === 'e2ee_device_revoked')
        return fail('device_revoked')
      if (error instanceof Error && error.message === 'e2ee_member_removed')
        return fail('member_removed')
      if (
        error instanceof Error &&
        ['e2ee_machine_not_owned', 'e2ee_machine_not_shared'].includes(error.message)
      )
        return fail(
          error.message === 'e2ee_machine_not_owned' ? 'machine_not_owned' : 'machine_not_shared'
        )
      // An unverifiable sharing policy is not a ledger failure.
      if (error instanceof Error && error.message === 'e2ee_machine_sharing_unavailable')
        return fail('sharing_unavailable')
      const reason =
        (error as { code?: string; reason?: string })?.code ??
        (error as { reason?: string })?.reason
      if (reason === 'key-update-required') return fail('key-update-required')
      if (reason === 'missing-binding') return fail('missing-binding')
      if (reason === 'conflict') return fail('conflict')
      // Automatic-admission refusals keep their precise code for the administrator.
      if (
        reason === 'member_invitation_invalid' ||
        reason === 'member_invitation_endorser_ineligible' ||
        reason === 'member_invitation_expired' ||
        reason === 'member_invitation_mismatch' ||
        reason === 'member_invitation_used'
      )
        return fail(reason)
      if (reason === 'invalid-input') return fail('invalid-input')
      return fail(
        reason === 'local-evidence-conflict' || reason === 'rollback'
          ? 'local-evidence-conflict'
          : 'invalid-ledger'
      )
    })
  )
type SavedOrigin = {
  stateHex: string
  genesis: string
  head: string
  length: number
  digest: string
  offset: string
}
const savedOrigin = (state: RetainedLedgerState, offset: string): SavedOrigin => ({
  stateHex: hex(state.bytes),
  genesis: hex(state.genesis.toBytes()),
  head: hex(state.head.toBytes()),
  length: state.length,
  digest: hex(state.stateDigest.toBytes()),
  offset
})
function restoreOrigin(value: SavedOrigin) {
  const state = {
    bytes: unhex(value.stateHex),
    genesis: Result.getOrThrow(Bytes.genesisHash(unhex(value.genesis))),
    head: Result.getOrThrow(Bytes.recordHash(unhex(value.head))),
    length: value.length,
    stateDigest: Result.getOrThrow(Bytes.recordHash(unhex(value.digest)))
  }
  const restored = restoreVerifiedState(state)
  if (Result.isFailure(restored))
    throw fail(restored.failure.code === 'upgrade-required' ? 'upgrade-required' : 'corrupt')
  return { kind: 'retained' as const, state, offset: value.offset }
}
type ObservedCheckpoint = NonNullable<Parameters<E2eeWorkspaceRuntime['open']>[1]>
type HistoryRow = { position: number; record: Uint8Array; locator: string | null }

/** One account's lazy workspace runtimes. The caller Scope owns custody/bootstrap;
 * close this host first. Every admitted native operation settles before stores close.
 */
/** The platform ports of one workspace's recovery; the host adds identity and ledger. */
export type DesktopWorkspaceRecoveryPorts = Pick<
  WorkspaceRecoveryInput,
  'vault' | 'local' | 'submitOriginal' | 'fetchCurrentEnvelope'
>

/** Engine keyring requests of one namespace; `installDeviceSigner` receives the derived P-384 key briefly. */
export type DesktopEngineKeyringSink = Omit<EngineKeyringSink['Service'], 'installSigner'> & {
  installDeviceSigner(deviceId: Uint8Array, signingKey: Uint8Array): Promise<unknown>
}

export const makeDesktopE2eeRuntimeHost = Effect.fn('DesktopE2eeRuntimeHost.open')(
  function* (options: {
    readonly directory: string
    readonly removeObsoleteCache?: typeof unlink
    readonly custody: DesktopE2eeCustody
    readonly bootstrap: Effect.Success<ReturnType<typeof makeDesktopE2eeBootstrap>>
    /** Optional iroh route for encrypted RPC; absent keeps Streams RPC only. */
    readonly iroh?: {
      readonly native: IrohNative
      readonly relays: import('@lody/platform').E2eeIrohRelays
      readonly proxyUrl?: string
    }
    /** A key round or ledger ingest succeeded: the native engine keyring reinstalls. */
    readonly onVerifiedChange?: (workspaceId: string) => void
    /** Ledger ingest recorded an upgrade-required halt: hold the native engine keyring. */
    readonly onUpgradeHalt?: (workspaceId: string) => void
    readonly onBeginCloseWorkspace?: (workspaceId: string) => void
  }) {
    const serial = yield* Semaphore.make(1)
    const verifiedChange =
      (workspaceId: string) =>
      <A, E, R>(self: Effect.Effect<A, E, R>) =>
        Effect.tap(self, () => Effect.sync(() => options.onVerifiedChange?.(workspaceId)))
    let stopping = false
    const entries = new Map<
      string,
      {
        installRecoveredKeys: (
          recovered: readonly (readonly [number, Bytes.EpochKey])[]
        ) => Effect.Effect<void, unknown>
        hasVerifiedTip: (tip: {
          readonly head: Bytes.RecordHash
          readonly length: number
        }) => Effect.Effect<boolean, unknown>
        recoveryOwner: (
          ports: DesktopWorkspaceRecoveryPorts
        ) => Effect.Effect<
          Effect.Success<ReturnType<typeof makeWorkspaceRecovery>>,
          unknown,
          Scope.Scope
        >
        abandonRecovery: (
          ports: Pick<DesktopWorkspaceRecoveryPorts, 'local' | 'submitOriginal'> & {
            readonly vaultId: string
          }
        ) => Effect.Effect<
          Effect.Success<ReturnType<typeof abandonWorkspaceRecovery>>,
          unknown,
          Scope.Scope
        >
        manage: (
          command: DesktopE2eeManagementCommand,
          ports: (signal: AbortSignal, feed: E2eeManagementFeed) => DesktopE2eeManagementRemote
        ) => Effect.Effect<unknown, unknown>
        managementState: () => Effect.Effect<import('@lody/platform').E2eeManagementState, unknown>
        ownedMachineSessionView: (
          machineId: string
        ) => Effect.Effect<import('@lody/platform').E2eeMachineSharingView | null, unknown>
        scope: Scope.Closeable
        pairing: ReturnType<typeof makeDesktopLocalPairing>
        remotePairing: ReturnType<typeof makeDesktopRemotePairing>
        personalPairing: ReturnType<typeof makeDesktopPersonalPairing>
        memberApprovals: ReturnType<typeof makeDesktopMemberApprovals>
        status: () => Effect.Effect<E2eeRuntimeStatus, unknown>
        /** The durable `upgrade-required` halt position, or null: one pin-store read, no
         * state export, key check, custody or lock. Every send path checks it. */
        upgradeHalt: () => Effect.Effect<number | null, unknown>
        ledgerView: () => Effect.Effect<E2eeRuntimeLedgerView, unknown>
        /** The position-1 declaration or due checkpoint this device must append first, or null. */
        writerPrefix: () => Effect.Effect<
          { workspaceId: string; requestId: string; recordHex: string } | null,
          unknown
        >
        prepareKeyDelivery: (
          recipient: string,
          mailbox: (signal: AbortSignal) => KeyMailbox['Service']
        ) => Effect.Effect<{ id: string; frameHex: string } | null, unknown>
        signForkClaimResolution: (input: {
          readonly targetMachineDeviceIdHex: string
          readonly conflictSignerDeviceIdHex: string
          readonly conflictPosition: number
          readonly localHeadHex: string
          readonly claimedHeadHex: string
          readonly requestIdHex?: string
        }) => Effect.Effect<{ readonly envelopeHex: string }, unknown>
        keyDeliveryTarget: (device: string) => Effect.Effect<boolean, unknown>
        accountAdmissionInstallable: (record: Uint8Array) => Effect.Effect<boolean, unknown>
        accountAdmissionOriginal: (row: {
          possessionEvidence: Uint8Array
        }) => Effect.Effect<Uint8Array | null, unknown>
        keyDeliveryEvidence: (
          recipient: string
        ) => Effect.Effect<
          string | { genesis: string; epoch: number; signal: AbortSignal },
          unknown
        >
        observe: (
          checkpoint: ObservedCheckpoint,
          proof?: readonly E2eeWorkspaceHistoryPage[]
        ) => Effect.Effect<void, unknown>
        stop: () => void
        isClosing: () => boolean
        close: Effect.Effect<void, DesktopE2eeRuntimeError>
        restartRequired: () => boolean
        keyRound: (
          mailbox: (signal: AbortSignal) => KeyMailbox['Service'],
          staging?: (signal: AbortSignal) => EpochStagingStore['Service'],
          refreshLedger?: (signal: AbortSignal) => DesktopE2eeManagementRemote['history'],
          mode?: KeyRoundMode,
          recipients?: readonly string[]
        ) => Effect.Effect<void, unknown>
        seal: (
          input: E2eeContentSeal
        ) => Effect.Effect<{ header: Uint8Array; sealed: Uint8Array }, unknown>
        openContent: (input: E2eeContentOpen) => Effect.Effect<Uint8Array, unknown>
        syncEngineKeyring: (
          sink: DesktopEngineKeyringSink
        ) => Effect.Effect<EngineKeyringReport, unknown>
        refreshSharingLedger: (
          readHistory: DesktopE2eeManagementRemote['history']
        ) => Effect.Effect<void, unknown>
        sharedMachineTargets: () => Effect.Effect<string[], unknown>
        sharing: Effect.Success<ReturnType<typeof makeLazyMachineSharingHost>>
        rpc: ReturnType<typeof makeE2eeRpcNative>
        /** This device's execution intent signature over one already-computed subject. */
        signIntent: (request: E2eeIntentSigningRequest) => Effect.Effect<E2eeSignedIntent, unknown>
        iroh: DesktopIrohClient | undefined
        ingest: (page: E2eeWorkspaceHistoryPage) => Effect.Effect<E2eeRuntimeStatus, unknown>
      }
    >()
    const openWorkspace = Effect.fnUntraced(function* (
      workspaceId: string,
      observed?: ObservedCheckpoint,
      proof?: readonly E2eeWorkspaceHistoryPage[]
    ) {
      if (typeof workspaceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId))
        return yield* fail('invalid-input')
      const openedEntry = entries.get(workspaceId)
      if (openedEntry) {
        if (openedEntry.isClosing())
          return yield* fail(openedEntry.restartRequired() ? 'restart-required' : 'closed')
        if (observed) yield* openedEntry.observe(observed, proof)
        return openedEntry
      }
      const removed = yield* options.bootstrap.removedReason(workspaceId)
      if (removed) return yield* fail(removed)
      const { creation, prior } = yield* options.bootstrap.runtimeOrigin(workspaceId)
      const genesis = yield* Effect.fromResult(Bytes.genesisHash(unhex(creation.genesisHash)))
      const readObservation = Effect.fnUntraced(function* (expected: ObservedCheckpoint) {
        if (
          !expected ||
          expected.genesisHash !== creation.genesisHash ||
          !Number.isSafeInteger(expected.length) ||
          expected.length < 1 ||
          !/^[0-9a-f]{64}$/.test(expected.headHash)
        )
          return yield* fail('local-evidence-conflict')
        const point = {
          head: Result.getOrThrow(Bytes.recordHash(unhex(expected.headHash))),
          length: expected.length
        }
        return point
      })
      const openingObservation = observed ? yield* readObservation(observed) : undefined
      const checkpointOrigin =
        'checkpointOrigin' in creation ? creation.checkpointOrigin : undefined
      const retainedOrigin = 'retainedOrigin' in creation ? creation.retainedOrigin : undefined
      const initialOrigin: Parameters<typeof LedgerFeed.layer>[0]['origin'] = checkpointOrigin
        ? checkpointOrigin.origin
        : retainedOrigin
          ? { kind: 'retained', state: retainedOrigin.state, offset: retainedOrigin.offset }
          : { kind: 'genesis', record: creation.record }
      const initialPoint = checkpointOrigin
        ? { head: checkpointOrigin.view.head, length: checkpointOrigin.view.length }
        : retainedOrigin
          ? { head: retainedOrigin.view.head, length: retainedOrigin.view.length }
          : { head: hashRecordBytes(creation.record), length: 1 }
      const initialCount = initialPoint.length
      const custody = prior ? yield* options.custody.successor(prior) : options.custody
      const root = join(options.directory, 'workspaces', workspaceId)
      const directory = prior ? join(root, 'after-' + prior) : root
      yield* Effect.tryPromise({
        try: () => mkdir(directory, { recursive: true, mode: 0o700 }),
        catch: () => fail('storage')
      })
      const scope = yield* Scope.make()
      const make = Effect.gen(function* () {
        const db = yield* Effect.acquireRelease(
          sql(() => {
            const connection = new DatabaseSync(join(directory, 'history.sqlite'))
            try {
              connection.exec(
                'PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records(position INTEGER PRIMARY KEY, record BLOB NOT NULL, locator TEXT); CREATE TABLE IF NOT EXISTS cache(id INTEGER PRIMARY KEY CHECK(id=1),name TEXT NOT NULL,origin TEXT)'
              )
            } catch (error) {
              connection.close()
              throw error
            }
            connection
              .prepare('INSERT OR IGNORE INTO records(position,record) VALUES(0,?)')
              .run(creation.record)
            const first = connection.prepare('SELECT record FROM records WHERE position=0').get()
            if (
              !(first?.record instanceof Uint8Array) ||
              hex(first.record) !== hex(creation.record)
            ) {
              connection.close()
              throw fail('local-evidence-conflict')
            }
            // Bootstrap verified these complete pages before retaining them. Reopening still
            // replays their originals below; only exact overlaps can enter this database.
            if ('historyPages' in creation && creation.historyPages) {
              connection.exec('BEGIN IMMEDIATE')
              try {
                for (const page of creation.historyPages) {
                  page.recordsHex.forEach((record, index) => {
                    const position = page.startIndex + index
                    const prior = connection
                      .prepare('SELECT record FROM records WHERE position=?')
                      .get(position)
                    if (
                      prior &&
                      (!(prior.record instanceof Uint8Array) || hex(prior.record) !== record)
                    )
                      throw fail('local-evidence-conflict')
                    connection
                      .prepare('INSERT OR IGNORE INTO records(position,record) VALUES(?,?)')
                      .run(position, unhex(record))
                  })
                  if (page.recordsHex.length)
                    connection
                      .prepare('UPDATE records SET locator=COALESCE(locator,?) WHERE position=?')
                      .run(page.position, page.startIndex + page.recordsHex.length - 1)
                }
                connection.exec('COMMIT')
              } catch (cause) {
                connection.exec('ROLLBACK')
                connection.close()
                throw cause
              }
            }
            if (checkpointOrigin) {
              const seeded: Array<{ position: number; record: Uint8Array; locator?: string }> = []
              if (checkpointOrigin.origin.kind === 'genesis') {
                const suffix = checkpointOrigin.origin.suffix
                if (suffix) {
                  suffix.records.forEach((rec, index) => {
                    seeded.push({
                      position: 1 + index,
                      record: rec,
                      ...(index === suffix.records.length - 1 ? { locator: suffix.offset } : {})
                    })
                  })
                }
              } else {
                const { join, offset, suffix } = checkpointOrigin.origin.checkpoint
                seeded.push({
                  position: join.position,
                  record: join.checkpointRecord,
                  ...(!suffix || suffix.records.length === 0 ? { locator: offset } : {})
                })
                if (suffix) {
                  suffix.records.forEach((rec, index) => {
                    seeded.push({
                      position: join.position + 1 + index,
                      record: rec,
                      ...(index === suffix.records.length - 1 ? { locator: suffix.offset } : {})
                    })
                  })
                }
              }
              if (seeded.length) {
                connection.exec('BEGIN IMMEDIATE')
                try {
                  for (const item of seeded) {
                    const prior = connection
                      .prepare('SELECT record FROM records WHERE position=?')
                      .get(item.position)
                    if (
                      prior &&
                      (!(prior.record instanceof Uint8Array) ||
                        hex(prior.record) !== hex(item.record))
                    )
                      throw fail('local-evidence-conflict')
                    connection
                      .prepare('INSERT OR IGNORE INTO records(position,record) VALUES(?,?)')
                      .run(item.position, item.record)
                    if (item.locator)
                      connection
                        .prepare('UPDATE records SET locator=COALESCE(locator,?) WHERE position=?')
                        .run(item.locator, item.position)
                  }
                  connection.exec('COMMIT')
                } catch (cause) {
                  connection.exec('ROLLBACK')
                  connection.close()
                  throw cause
                }
              }
            }
            connection
              .prepare('INSERT OR IGNORE INTO cache(id,name) VALUES(1,?)')
              .run('ledger-feed.sqlite')
            return connection
          }),
          (connection) => Effect.sync(() => connection.close())
        )
        const device = yield* custody.openDevice(genesis)
        const base = Layer.mergeAll(
          desktopE2eePorts(custody, device),
          Layer.succeed(WorkspaceScope, { genesis })
        )
        const stores = Layer.mergeAll(
          sqliteLedgerPinStore({
            path: join(root, 'ledger-pin.sqlite'),
            mode: 'create-or-open'
          }),
          sqliteInstalledKeyStore({
            path: join(directory, 'installed-keys.sqlite'),
            mode: 'create-or-open'
          })
        ).pipe(Layer.provideMerge(base))
        const storeContext = yield* Layer.buildWithScope(stores, scope).pipe(
          Effect.mapError(pinFailure)
        )
        const pins = Context.get(storeContext, LedgerPinStore)
        const installedStore = Context.get(storeContext, InstalledKeyStore)
        let pin = yield* pins.read().pipe(Effect.mapError(pinFailure))
        let minimumPin = pin
        // Reject contradictions already known locally before requesting any prefix proof.
        if (
          openingObservation &&
          [pin, initialPoint].some(
            (known) =>
              known?.length === openingObservation.length &&
              !known.head.equals(openingObservation.head)
          )
        )
          return yield* fail('local-evidence-conflict')
        const rows = () =>
          db
            .prepare('SELECT position,record,locator FROM records ORDER BY position')
            .all() as unknown as HistoryRow[]
        const originals = yield* sql(rows)
        const suffix = originals.filter((row) => row.position >= initialCount)
        if (suffix.some((row, index) => row.position !== initialCount + index))
          return yield* fail('local-history-recovery-required')
        const endpoint = suffix.length
          ? { head: hashRecordBytes(suffix.at(-1)!.record), length: suffix.at(-1)!.position + 1 }
          : initialPoint
        let prefixProof: import('@lody/e2ee-core/protocol').LedgerView | undefined
        const proveCheckpointPrefix = Effect.fnUntraced(function* (
          point: { head: ReturnType<typeof hashRecordBytes>; length: number },
          pages?: readonly E2eeWorkspaceHistoryPage[],
          additionalPoint?: typeof point
        ) {
          if (!checkpointOrigin) return yield* fail('local-evidence-conflict')
          if (!prefixProof) {
            let prefix = (yield* sql(rows)).filter((row) => row.position < initialCount)
            if (prefix.length !== initialCount || prefix.some((row, i) => row.position !== i)) {
              if (!pages) return yield* fail('snapshot-history-required')
              yield* verifyMemberHistory(
                {
                  workspaceId,
                  genesisHash: creation.genesisHash,
                  genesisRecordHex: hex(creation.record)
                },
                pages
              )
              prefix = pages
                .flatMap((page) =>
                  page.recordsHex.map((record, i) => ({
                    position: page.startIndex + i,
                    record: unhex(record),
                    locator: null
                  }))
                )
                .slice(0, initialCount)
            }
            const replayed = yield* verifyLedgerEffect({
              anchor: genesis,
              records: prefix.map((row) => row.record),
              checkpoint: initialPoint
            }).pipe(
              Effect.mapError((error) =>
                error.code === 'checkpoint-mismatch' ? fail('local-evidence-conflict') : error
              )
            )
            if (
              !Result.getOrThrow(ledgerStateDigest(replayed)).equals(
                Result.getOrThrow(ledgerStateDigest(checkpointOrigin.view))
              )
            )
              return yield* fail('local-evidence-conflict')
            if (!Result.getOrThrow(hasVerifiedTip(replayed, point)))
              return yield* fail('local-evidence-conflict')
            if (additionalPoint && additionalPoint.length <= endpoint.length) {
              const evidence =
                additionalPoint.length <= replayed.length
                  ? replayed
                  : yield* extendLedgerEffect(
                      replayed,
                      suffix.map((row) => row.record),
                      endpoint
                    )
              if (!Result.getOrThrow(hasVerifiedTip(evidence, additionalPoint)))
                return yield* fail('local-evidence-conflict')
            }
            yield* sql(() => {
              db.exec('BEGIN IMMEDIATE')
              try {
                for (const row of prefix) {
                  const prior = db
                    .prepare('SELECT record FROM records WHERE position=?')
                    .get(row.position)
                  if (
                    prior &&
                    (!(prior.record instanceof Uint8Array) ||
                      !Buffer.from(prior.record).equals(row.record))
                  )
                    throw fail('local-evidence-conflict')
                  db.prepare('INSERT OR IGNORE INTO records(position,record) VALUES(?,?)').run(
                    row.position,
                    row.record
                  )
                }
                db.exec('COMMIT')
              } catch (error) {
                db.exec('ROLLBACK')
                throw error
              }
            })
            prefixProof = replayed
          }
          if (!Result.getOrThrow(hasVerifiedTip(prefixProof, point)))
            return yield* fail('local-evidence-conflict')
          return undefined
        })
        if (pin && pin.length < initialCount) {
          if (
            !prior ||
            !checkpointOrigin ||
            !Result.getOrThrow(hasVerifiedTip(checkpointOrigin.view, pin))
          )
            yield* proveCheckpointPrefix(pin, proof, openingObservation)
          yield* pins.write(initialPoint)
          pin = minimumPin = initialPoint
        }
        const replayOriginals = (): Effect.Effect<
          import('@lody/e2ee-core/protocol').LedgerView,
          unknown
        > =>
          checkpointOrigin
            ? extendLedgerEffect(
                checkpointOrigin.view,
                rows()
                  .filter((row) => row.position >= initialCount)
                  .map((row) => row.record),
                endpoint
              )
            : retainedOrigin
              ? extendLedgerEffect(
                  retainedOrigin.view,
                  rows()
                    .filter((row) => row.position >= initialCount)
                    .map((row) => row.record),
                  endpoint
                )
              : verifyLedgerEffect({
                  anchor: genesis,
                  records: rows().map((row) => row.record),
                  checkpoint: endpoint
                })
        const checkpointOffset =
          checkpointOrigin?.origin.kind === 'checkpoint'
            ? (checkpointOrigin.origin.checkpoint.suffix?.offset ??
              checkpointOrigin.origin.checkpoint.offset)
            : checkpointOrigin?.origin.kind === 'genesis'
              ? (checkpointOrigin.origin.suffix?.offset ?? null)
              : null
        const currentLocator = () => {
          const row = db
            .prepare(
              'SELECT locator FROM records WHERE locator IS NOT NULL ORDER BY position DESC LIMIT 1'
            )
            .get()
          return typeof row?.locator === 'string'
            ? row.locator
            : (checkpointOffset ?? retainedOrigin?.offset ?? null)
        }
        // Core calls append only after authenticating the complete page. Persist
        // its originals first so a crash can never leave the pin ahead of them.
        const journaledFeedStore = (name: string) =>
          Layer.effect(
            LedgerFeedStore,
            Effect.gen(function* () {
              const store = yield* LedgerFeedStore
              return LedgerFeedStore.of({
                ...store,
                append: (expected, records, tail) =>
                  Effect.gen(function* () {
                    yield* sql(() => {
                      db.exec('BEGIN IMMEDIATE')
                      try {
                        for (let index = 0; index < records.length; index++) {
                          const position = expected.count + index
                          const record = records[index]!
                          const existing = db
                            .prepare('SELECT record FROM records WHERE position=?')
                            .get(position)
                          if (
                            existing &&
                            (!(existing.record instanceof Uint8Array) ||
                              hex(existing.record) !== hex(record))
                          )
                            throw fail('local-evidence-conflict')
                          db.prepare(
                            'INSERT OR IGNORE INTO records(position,record) VALUES(?,?)'
                          ).run(position, record)
                        }
                        db.prepare('UPDATE records SET locator=? WHERE position=?').run(
                          tail.offset,
                          tail.count - 1
                        )
                        db.exec('COMMIT')
                      } catch (error) {
                        db.exec('ROLLBACK')
                        throw error
                      }
                    }).pipe(
                      Effect.mapError(
                        () => new LocalStoreError({ store: 'LedgerFeedStore', reason: 'storage' })
                      )
                    )
                    yield* store.append(expected, records, tail)
                  })
              })
            })
          ).pipe(
            Layer.provide(
              sqliteLedgerFeedStore({ path: join(directory, name), mode: 'create-or-open' })
            )
          )
        let sharingOwner: Effect.Success<ReturnType<typeof makeLazyMachineSharingHost>> | undefined
        const openFeed = (
          name: string,
          origin: Parameters<typeof LedgerFeed.layer>[0]['origin'],
          expected: typeof endpoint
        ) =>
          Effect.gen(function* () {
            if (!/^[a-z0-9-]+\.sqlite$/.test(name)) return yield* fail('corrupt')
            const feedScope = yield* Scope.make()
            const suffixRecords =
              origin.kind === 'checkpoint'
                ? (origin.checkpoint.suffix?.records ?? [])
                : origin.kind === 'genesis'
                  ? (origin.suffix?.records ?? [])
                  : []
            const suffixBytes = suffixRecords.reduce((sum, rec) => sum + rec.byteLength, 0)
            const originBudget = Math.min(
              1_000_000_000,
              (origin.kind === 'checkpoint' ? origin.checkpoint.join.snapshot.byteLength : 0) +
                suffixBytes +
                64 * 1024 * 1024
            )
            const layer = LedgerFeed.layer({
              origin,
              expected,
              budget: {
                maxRecords: Math.max(1_000_000, suffixRecords.length),
                maxBytes: Math.max(64 * 1024 * 1024, originBudget)
              }
            }).pipe(
              Layer.provideMerge(journaledFeedStore(name)),
              Layer.provideMerge(
                Layer.succeed(LedgerFeedInvalidation, {
                  invalidate: () => sharingOwner?.invalidate()
                })
              ),
              Layer.provideMerge(base)
            )
            const result = yield* Effect.result(Layer.buildWithScope(layer, feedScope))
            if (Result.isFailure(result)) {
              yield* Scope.close(feedScope, Exit.void)
              return yield* result.failure
            }
            yield* Effect.addFinalizer(() => Scope.close(feedScope, Exit.void))
            return { feed: Context.get(result.success, LedgerFeed), feedScope }
          })
        const cache = yield* sql(() =>
          db.prepare('SELECT name,origin FROM cache WHERE id=1').get()!
        )
        let compactedAt = initialCount
        let cachedScope: Scope.Closeable | undefined
        const cached = yield* Effect.result(
          Effect.gen(function* () {
            const origin = yield* sql(() =>
              typeof cache.origin === 'string'
                ? restoreOrigin(JSON.parse(cache.origin))
                : initialOrigin
            )
            compactedAt = origin.kind === 'retained' ? origin.state.length : initialCount
            // A retained cache ahead of the independent pin is invalid, never new authority.
            if (
              origin.kind === 'retained' &&
              !retainedOrigin &&
              (!pin || pin.length < origin.state.length)
            )
              return yield* fail('corrupt')
            const opened = yield* openFeed(
              String(cache.name),
              origin,
              origin.kind === 'retained' ? (pin ?? endpoint) : endpoint
            )
            cachedScope = opened.feedScope
            const state = yield* opened.feed.current()
            if (
              state.view.length !== endpoint.length ||
              !state.view.head.equals(endpoint.head) ||
              (state.bootstrap ? null : state.offset) !== currentLocator()
            ) {
              return yield* fail('corrupt')
            }
            return opened.feed
          })
        )
        let feed: LedgerFeed['Service']
        if (Result.isSuccess(cached)) feed = cached.success
        else if (
          cached.failure instanceof DesktopE2eeRuntimeError &&
          cached.failure.code === 'upgrade-required'
        ) {
          if (cachedScope) yield* Scope.close(cachedScope, Exit.void)
          const saved = JSON.parse(String(cache.origin)) as SavedOrigin
          yield* pins.upgradeRequired
            .record({
              position: saved.length - 1,
              head: Result.getOrThrow(Bytes.recordHash(unhex(saved.head)))
            })
            .pipe(Effect.mapError(pinFailure))
          return yield* cached.failure
        } else {
          if (cachedScope) yield* Scope.close(cachedScope, Exit.void)
          compactedAt = initialCount
          // Cache is disposable; prove the original history and pin before replacing it.
          const view = yield* replayOriginals().pipe(Effect.mapError(historyFailure))
          if (pin && view.length >= pin.length) {
            const contains = yield* Effect.fromResult(hasVerifiedTip(view, pin))
            if (!contains) return yield* fail('local-evidence-conflict')
          }
          if (typeof cache.origin === 'string') {
            const restored = yield* Effect.result(
              sql(() => restoreOrigin(JSON.parse(cache.origin as string)))
            )
            if (Result.isSuccess(restored)) {
              const containsOrigin = yield* Effect.fromResult(
                hasVerifiedTip(view, {
                  head: restored.success.state.head,
                  length: restored.success.state.length
                })
              )
              if (!containsOrigin) return yield* fail('local-evidence-conflict')
            }
          }
          const name = `ledger-feed-${randomUUID()}.sqlite`
          const opened = yield* openFeed(name, initialOrigin, initialPoint)
          feed = opened.feed
          let chunk: Uint8Array[] = []
          const hasCompactOrigin = checkpointOrigin !== undefined || retainedOrigin !== undefined
          for (const row of hasCompactOrigin ? suffix : originals) {
            chunk.push(row.record)
            if (row.locator !== null) {
              const before = yield* feed.current()
              yield* feed.accept(
                {
                  requestOffset: before.offset,
                  nextOffset: row.locator,
                  records: chunk,
                  upToDate: true
                },
                { head: hashRecordBytes(row.record), length: row.position + 1 }
              )
              chunk = []
            }
          }
          if (chunk.length > 0 && (hasCompactOrigin || originals.length !== 1))
            return yield* fail('corrupt')
          yield* sql(() => db.prepare('UPDATE cache SET name=?,origin=NULL WHERE id=1').run(name))
          // Only the replaced, verified-disposable feed is collected. Originals and pins remain.
          if (
            typeof cache.name === 'string' &&
            /^ledger-feed(?:-[a-f0-9-]{36})?\.sqlite$/.test(cache.name)
          ) {
            yield* Effect.tryPromise({
              try: async () => {
                for (const sidecar of ['', '-wal', '-shm'])
                  await (options.removeObsoleteCache ?? unlink)(
                    join(directory, cache.name as string) + sidecar
                  ).catch((error) => {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                      console.warn('[E2EE] Cache cleanup pending', {
                        code: 'e2ee_cache_cleanup_pending'
                      })
                  })
              },
              catch: () => fail('storage')
            })
          }
        }
        const observe = Effect.fnUntraced(function* (
          expected: ObservedCheckpoint,
          pages?: readonly E2eeWorkspaceHistoryPage[]
        ) {
          const point = yield* readObservation(expected)
          if (minimumPin?.length === point.length && !minimumPin.head.equals(point.head))
            return yield* fail('local-evidence-conflict')
          const current = (yield* feed.current()).view
          if (current.length >= point.length) {
            let contains = Result.getOrThrow(hasVerifiedTip(current, point))
            if (!contains && checkpointOrigin && point.length < initialCount) {
              yield* proveCheckpointPrefix(point, pages)
              contains = true
            }
            if (!contains) {
              const proofRecords = yield* sql(rows)
              const replayed = yield* checkpointOrigin
                ? extendLedgerEffect(
                    checkpointOrigin.view,
                    proofRecords
                      .filter((row) => row.position >= initialCount)
                      .map((row) => row.record),
                    { head: current.head, length: current.length }
                  )
                : verifyLedgerEffect({
                    anchor: genesis,
                    records: proofRecords.map((row) => row.record),
                    checkpoint: { head: current.head, length: current.length }
                  })
              contains = Result.getOrThrow(hasVerifiedTip(replayed, point))
            }
            if (!contains) return yield* fail('local-evidence-conflict')
          }
          // This is a prior local verifier's restriction, never a source of permission.
          if (!minimumPin || minimumPin.length < point.length) {
            const nextPin = checkpointOrigin && point.length < initialCount ? initialPoint : point
            yield* pins.write(nextPin)
            minimumPin = nextPin
          }
          return undefined
        })
        if (observed) yield* observe(observed, proof)
        const pending = (view: { length: number }) =>
          Boolean(minimumPin && view.length < minimumPin.length)
        const verifiedLayer = VerifiedLedger.layer.pipe(
          Layer.provideMerge(
            Layer.succeed(LedgerViewSource, {
              current: () =>
                Effect.gen(function* () {
                  const view = (yield* feed.current()).view
                  if (pending(view)) return yield* fail('local-evidence-conflict')
                  return view
                }).pipe(Effect.mapError((cause) => new LedgerViewSourceError({ cause })))
            })
          ),
          Layer.provideMerge(Layer.succeed(LedgerPinStore, pins)),
          Layer.provideMerge(base)
        )
        const verifiedContext = yield* Layer.buildWithScope(verifiedLayer, scope)
        const verified = Context.get(verifiedContext, VerifiedLedger)
        if (
          !pending((yield* feed.current()).view) &&
          (yield* verified.upgradeRequired()) === null
        ) {
          const view = yield* verified.current()
          minimumPin = { head: view.head, length: view.length }
        }
        const pairing = yield* sql(() =>
          makeDesktopLocalPairing({
            db,
            workspaceId,
            genesis,
            signer: device,
            ledgerSigner: device.ledgerSigner,
            current: () => verified.current()
          })
        )
        const remotePairing = yield* sql(() =>
          makeDesktopRemotePairing({
            db,
            workspaceId,
            genesis,
            signer: device,
            ledgerSigner: device.ledgerSigner,
            current: () => verified.current()
          })
        )
        const personalPairing = yield* sql(() =>
          makeDesktopPersonalPairing({
            db,
            workspaceId,
            genesis,
            genesisRecord: creation.record,
            signer: device,
            ledgerSigner: device.ledgerSigner,
            current: () => verified.current(),
            offset: () => Effect.map(feed.current(), (state) => state.offset)
          })
        )
        const memberApprovals = yield* sql(() =>
          makeDesktopMemberApprovals({
            db,
            workspaceId,
            genesis,
            genesisRecord: creation.record,
            signer: device,
            ledgerSigner: device.ledgerSigner,
            current: () => verified.current()
          })
        )
        const keysLayer = InstalledEpochKeys.layer.pipe(
          Layer.provideMerge(Layer.succeed(InstalledKeyStore, installedStore)),
          Layer.provideMerge(Layer.succeed(VerifiedLedger, verified)),
          Layer.provideMerge(base)
        )
        const keysContext = yield* Layer.buildWithScope(keysLayer, scope)
        const keys = Context.get(keysContext, InstalledEpochKeys)
        // insertIfAbsent preserves the creation's original protected key; never repair it.
        if (creation.epochBlob) {
          yield* installedStore.insertIfAbsent(0, creation.epochBlob)
          // Key health cannot prevent opening the independently verified ledger.
        }
        const historyContext = yield* Layer.buildWithScope(
          InstalledEpochHistory.layer.pipe(
            Layer.provide(Layer.succeed(VerifiedLedger, verified)),
            Layer.provide(Layer.succeed(InstalledEpochKeys, keys))
          ),
          scope
        )
        let maintenancePorts:
          | Context.Context<
              | KeyMailbox
              | VerifiedLedger
              | InstalledEpochKeys
              | EpochPublicationSource
              | Layer.Success<typeof base>
            >
          | undefined
        let receiverContext: Context.Context<KeyReceiver> | undefined
        let distributorContext: Context.Context<KeyDistributor> | undefined
        let repairContext: Context.Context<KeyRepair> | undefined
        let maintainKeys: Effect.Success<ReturnType<typeof makeDesktopKeyMaintenance>> | undefined
        let round: Deferred.Deferred<void, unknown> | undefined
        // `receive` installs this device's key only; `distribute` only reconciles and sends; `full`
        // is maintenance; `supply` is `full` on a refreshed ledger, sending only where a key is missing.
        let roundMode: KeyRoundMode = 'full'
        let roundRecipients: Set<string> | undefined
        let managing: Deferred.Deferred<void, unknown> | undefined
        let managementStores: Context.Context<EpochCandidateStore | SubmissionJournal> | undefined
        const localManagement = Effect.fnUntraced(function* () {
          if (!managementStores)
            managementStores = yield* Layer.buildWithScope(
              desktopManagementStores(directory, device).pipe(Layer.provide(base)),
              scope
            )
          return managementStores
        })
        let manager: Effect.Success<ReturnType<typeof makeDesktopE2eeManagement>> | undefined
        let currentManagementRemote: DesktopE2eeManagementRemote | undefined
        let roundAgain = false
        let closing = false
        const networkAbort = new AbortController()
        const stop = () => {
          closing = true
          sharingOwner?.stop()
          roundAgain = false
          networkAbort.abort()
        }
        let closeFailed = false
        let closeDone: Deferred.Deferred<void, DesktopE2eeRuntimeError> | undefined
        const closeEntry = Effect.suspend(() => {
          if (closeDone) return Deferred.await(closeDone)
          closeDone = Deferred.makeUnsafe<void, DesktopE2eeRuntimeError>()
          const done = closeDone
          stop()
          return Effect.uninterruptible(
            Effect.gen(function* () {
              if (round) yield* Effect.exit(Deferred.await(round))
              if (managing) yield* Effect.exit(Deferred.await(managing))
              const result = yield* Effect.exit(Scope.close(scope, Exit.void))
              if (Exit.isFailure(result)) {
                closeFailed = true
                rememberDesktopE2eeFailure('runtime-close', result.cause)
              }
              const receipt = Exit.isFailure(result)
                ? Exit.fail(fail('restart-required'))
                : Exit.void
              yield* Deferred.done(done, receipt)
              return yield* receipt
            })
          )
        })
        const isClosing = () => closing
        const publicationSource = Layer.succeed(EpochPublicationSource, {
          current: (view) =>
            sql(() => {
              const epoch = view.inspectState().epoch.number
              if (epoch === 0) return creation.record
              for (const row of rows()
                .filter((candidate) => candidate.position < view.length)
                .reverse()) {
                const parsed = Result.getOrThrow(decodeRecord(row.record)).body
                if (
                  parsed.type === 'ordinary' &&
                  isEpochPublication(parsed.operation) &&
                  parsed.operation.epoch === epoch
                )
                  return row.record
              }
              return null
            }).pipe(
              Effect.mapError(
                () =>
                  new LocalStoreError({
                    store: 'EpochPublicationSource',
                    reason: 'corrupt'
                  })
              )
            )
        })
        const prepareKeyDelivery = (
          recipient: string,
          mailbox: (signal: AbortSignal) => KeyMailbox['Service']
        ) =>
          Effect.scoped(
            Effect.gen(function* () {
              if (closing) return yield* fail('closed')
              const context = yield* Layer.build(
                KeyDistributor.layer.pipe(
                  Layer.provideMerge(KeyReceiver.layer),
                  Layer.provide(
                    Layer.mergeAll(
                      sqliteDeliveryOutbox({
                        path: join(directory, 'outbox.sqlite'),
                        mode: 'create-or-open'
                      }),
                      sqliteDistributionJournal({
                        path: join(directory, 'distribution.sqlite'),
                        mode: 'create-or-open'
                      }),
                      sqliteReceiveJournal({
                        path: join(directory, 'receive.sqlite'),
                        mode: 'create-or-open'
                      }),
                      Layer.succeed(KeyMailbox, mailbox(networkAbort.signal)),
                      Layer.succeed(VerifiedLedger, verified),
                      Layer.succeed(InstalledEpochKeys, keys),
                      publicationSource
                    ).pipe(Layer.provideMerge(base))
                  )
                )
              )
              const distributor = Context.get(context, KeyDistributor)
              if (!distributor.prepareDelivery) return null
              const prepared = yield* distributor.prepareDelivery(recipient)
              return { id: prepared.id, frameHex: hex(prepared.frame) }
            })
          )
        let currentRoundMailbox: KeyMailbox['Service'] | undefined
        const keyRound = Effect.fnUntraced(function* (
          mailbox: (signal: AbortSignal) => KeyMailbox['Service'],
          staging?: (signal: AbortSignal) => EpochStagingStore['Service'],
          refreshLedger?: (signal: AbortSignal) => DesktopE2eeManagementRemote['history'],
          mode: KeyRoundMode = 'full',
          recipients?: readonly string[]
        ) {
          if (closing) return yield* fail('closed')
          if (mode === 'full' && recipients === undefined) roundAgain = true
          // A targeted request may follow a new admission after a running round
          // captured its recipients. Wait it out and reconcile the target again.
          // Only broad full rounds coalesce, scheduling their existing follow-up pass.
          while (round) {
            const joined = round
            if (
              mode === 'full' &&
              recipients === undefined &&
              roundMode === 'full' &&
              roundRecipients === undefined
            )
              return yield* Deferred.await(joined)
            yield* Effect.exit(Deferred.await(joined))
            if (closing) return yield* fail('closed')
          }
          const done = Deferred.makeUnsafe<void, unknown>()
          round = done
          roundMode = mode
          roundRecipients = recipients ? new Set(recipients) : undefined
          const result = yield* Effect.exit(
            Effect.uninterruptible(
              Effect.gen(function* () {
                currentRoundMailbox = mailbox(networkAbort.signal)
                // Delegate mailbox calls to the active round so per-round abort signals
                // take effect without rebuilding journals across rounds.
                const ports = Effect.fnUntraced(function* () {
                  if (!maintenancePorts)
                    maintenancePorts = yield* Layer.buildWithScope(
                      Layer.mergeAll(
                        Layer.succeed(KeyMailbox, {
                          status: (slot) => currentRoundMailbox!.status(slot),
                          report: (report, publication) =>
                            currentRoundMailbox!.report(report, publication),
                          fetch: (epoch, cursor, limit) =>
                            currentRoundMailbox!.fetch(epoch, cursor, limit),
                          repair: (slot, id, rejectedDigest) =>
                            currentRoundMailbox!.repair(slot, id, rejectedDigest),
                          put: (id, frame) => currentRoundMailbox!.put(id, frame),
                          read: (id) => currentRoundMailbox!.read(id)
                        }),
                        Layer.succeed(VerifiedLedger, verified),
                        Layer.succeed(InstalledEpochKeys, keys),
                        publicationSource,
                        base
                      ),
                      scope
                    )
                  return Layer.succeedContext(maintenancePorts)
                })
                const ensureReceiver = Effect.fnUntraced(function* () {
                  if (!receiverContext)
                    receiverContext = yield* Layer.buildWithScope(
                      KeyReceiver.layer.pipe(
                        Layer.provide(
                          sqliteReceiveJournal({
                            path: join(directory, 'receive.sqlite'),
                            mode: 'create-or-open'
                          }).pipe(Layer.provideMerge(yield* ports()))
                        )
                      ),
                      scope
                    )
                  return receiverContext
                })
                // KeyDistributor records this device's own publication through KeyReceiver.
                const ensureDistributor = Effect.fnUntraced(function* () {
                  if (!distributorContext) {
                    const receiver = yield* ensureReceiver()
                    distributorContext = yield* Layer.buildWithScope(
                      KeyDistributor.layer.pipe(
                        Layer.provide(
                          Layer.mergeAll(
                            sqliteDeliveryOutbox({
                              path: join(directory, 'outbox.sqlite'),
                              mode: 'create-or-open'
                            }),
                            sqliteDistributionJournal({
                              path: join(directory, 'distribution.sqlite'),
                              mode: 'create-or-open'
                            })
                          ).pipe(
                            Layer.provideMerge(
                              Layer.merge(yield* ports(), Layer.succeedContext(receiver))
                            )
                          )
                        )
                      ),
                      scope
                    )
                  }
                  return distributorContext
                })
                const ensureRepair = Effect.fnUntraced(function* () {
                  if (!repairContext)
                    repairContext = yield* Layer.buildWithScope(
                      KeyRepair.layer.pipe(
                        Layer.provide(
                          sqliteRepairJournal({
                            path: join(directory, 'repair.sqlite'),
                            mode: 'create-or-open'
                          }).pipe(Layer.provideMerge(yield* ports()))
                        )
                      ),
                      scope
                    )
                  return repairContext
                })
                const prepareReceive = Effect.fnUntraced(function* () {
                  const view = yield* verified.current()
                  const epoch = view.inspectState().epoch.number
                  const currentReceiver = Context.get(yield* ensureReceiver(), KeyReceiver)
                  const beforeReceive = Effect.gen(function* () {
                    const checked = yield* Effect.result(keys.check(epoch))
                    if (staging && epoch > 0 && Result.isFailure(checked)) {
                      const located = getCommittedEpochStagingKey(view, epoch)
                      // A snapshot-joined device without this publication original uses mailbox/history.
                      if (Result.isSuccess(located)) {
                        // Staging denial or I/O failure must not gate verified mailbox receipt.
                        const group = yield* staging(networkAbort.signal)
                          .readGroup(located.success)
                          .pipe(Effect.catch(() => Effect.succeed(null)))
                        if (
                          group?.envelopes.some(
                            (row) => row.recipient === hex(device.ledgerSigner.deviceId)
                          )
                        )
                          yield* currentReceiver.receiveStagedGroup(group)
                      } else if (view.verification !== 'endorsed-snapshot')
                        return yield* located.failure
                    }
                    return undefined
                  })
                  return { epoch, currentReceiver, beforeReceive }
                })
                if (mode === 'distribute') {
                  // Only this device's deliveries: reconcile targets, resume pending sends,
                  // acknowledge ended tasks. Receiving and repair stay with a full round.
                  const distributor = Context.get(yield* ensureDistributor(), KeyDistributor)
                  yield* distributor.reconcileCurrentEpoch(100, null, recipients)
                  yield* distributor.resumePendingDeliveries(100, null)
                  const ended = yield* distributor.results(100, null)
                  for (const item of ended.items) yield* distributor.acknowledge(item.id)
                  return undefined
                }
                if (mode === 'receive-preview') {
                  const { epoch, currentReceiver } = yield* prepareReceive()
                  yield* Effect.result(currentReceiver.fetchAndInstall(null, 100))
                  if (Result.isFailure(yield* Effect.result(keys.check(epoch))))
                    yield* currentReceiver.fetchAndInstall(null, 100)
                  return undefined
                }
                if (mode === 'receive') {
                  // Only this device's own key, from a staged group or the mailbox. Queued
                  // installation reports, distribution and repair stay with a full round.
                  const { epoch, currentReceiver, beforeReceive } = yield* prepareReceive()
                  yield* beforeReceive
                  if (Result.isSuccess(yield* Effect.result(keys.check(epoch)))) return undefined
                  yield* currentReceiver.resume(100, null)
                  yield* currentReceiver.fetchAndInstall(null, 100)
                  return undefined
                }
                if (mode === 'supply') {
                  if (!refreshLedger) return yield* fail('invalid-input')
                  yield* refreshManagementHistory(refreshLedger(networkAbort.signal))
                }
                let passes = 0
                let refreshedUnknown = false
                do {
                  roundAgain = false
                  const { epoch, beforeReceive } = yield* prepareReceive()
                  if (!maintainKeys) {
                    const maintenance = Context.merge(
                      Context.merge(yield* ensureReceiver(), yield* ensureDistributor()),
                      yield* ensureRepair()
                    )
                    maintainKeys = yield* makeDesktopKeyMaintenance().pipe(
                      Effect.provide(maintenance)
                    )
                  }
                  const needsRefresh = yield* maintainKeys(
                    epoch,
                    beforeReceive,
                    passes === 0 ? recipients : undefined,
                    mode === 'supply'
                  )
                  if (needsRefresh && refreshLedger && !refreshedUnknown) {
                    refreshedUnknown = true
                    // Delivery already ran. Refresh only this workspace through the
                    // existing verified ingest, outside native/account locks.
                    yield* refreshManagementHistory(refreshLedger(networkAbort.signal))
                    roundAgain = true
                  }
                } while (roundAgain && ++passes < 4 && !isClosing())
                return undefined
              })
            )
          )
          round = undefined
          roundMode = 'full'
          roundRecipients = undefined
          currentRoundMailbox = undefined
          yield* Deferred.done(done, result)
          return yield* result
        }, Effect.uninterruptible)
        const history = Context.get(historyContext, InstalledEpochHistory)
        const sharing = yield* makeLazyMachineSharingHost({
          store: openSqliteMachineSharingStore(join(directory, 'machine-sharing.sqlite')),
          admissionHistory: (view) =>
            sql(() =>
              rows()
                .filter((row) => row.position < view.length)
                .map((row) => ({ length: row.position + 1, record: new Uint8Array(row.record) }))
            ),
          workspaceId,
          genesisHash: hex(genesis.toBytes()),
          signer: device.ledgerSigner,
          ledger: () => verified.current(),
          readEpochKey: (epoch) => history.read(epoch),
          credential: () => options.bootstrap.deviceCredential(workspaceId),
          // Public methods refresh through their captured device-authenticated history before calling this host.
          refreshLedger: () => Effect.void
        })
        sharingOwner = sharing
        const signIntent = Effect.fnUntraced(function* (request: E2eeIntentSigningRequest) {
          const view = yield* verified.current()
          if (request.kind === E2EE_INTENT_KIND.permissionResponse) {
            const state = view.inspectState()
            const own = deviceByTransportKey(state, device.publicKey)
            const member = own ? state.members.get(hex(own.membershipId.toBytes())) : undefined
            if (
              pending(view) ||
              (own?.kind !== 'personal' && own?.kind !== 'machine') ||
              !member ||
              member.role === 'guest'
            ) {
              return yield* fail('management_unauthorized')
            }
          }
          const ledgerPosition = view.length - 1
          const signature = yield* signExecutionIntent({
            ...request,
            genesis,
            ledgerPosition,
            ledgerHead: view.head,
            signer: device.ledgerSigner
          })
          return {
            signerDeviceId: device.deviceId,
            ledgerPosition,
            ledgerHead: view.head.toBytes(),
            signature
          }
        })
        const rpc = makeE2eeRpcNative({
          workspaceId,
          requesterDevice: hex(device.publicKey.toBytes()),
          originals: new E2eeRpcOriginals(join(directory, 'rpc-originals.sqlite')),
          ledger: () => verified.current(),
          signIntent,
          binding: (resource) =>
            makeRealtimeContentBinding({
              genesis,
              resource,
              signer: device.ledgerSigner,
              ledger: () => verified.current(),
              readEpochKey: (epoch) => history.read(epoch)
            })
        })
        yield* Effect.addFinalizer(() => rpc.close().pipe(Effect.orDie))
        // Lives with this entry (its reader leases); the endpoint opens on first use.
        const iroh = options.iroh
          ? yield* makeDesktopIrohClient({
              native: options.iroh.native,
              relays: options.iroh.relays,
              ...(options.iroh.proxyUrl ? { proxyUrl: options.iroh.proxyUrl } : {}),
              withSeed: (open) => custody.withTransportSeed(genesis, device.publicKey, open),
              ledger: () => verified.current()
            })
          : undefined
        const bindings = new Map<
          string,
          Effect.Success<ReturnType<typeof makeStreamsUpdateBinding>>
        >()
        const binding = Effect.fnUntraced(function* (room: E2eeContentSeal['room']) {
          const descriptor = yield* Effect.try({
            try: () => encryptedContentRoom(workspaceId, room),
            catch: () => fail('invalid-input')
          })
          let value = bindings.get(descriptor.resource)
          if (!value) {
            value = yield* makeStreamsUpdateBinding({
              ...descriptor,
              genesis,
              // Renderer epochs are stale hints, never encryption authority.
              // Core captures the verified current epoch when each seal starts.
              writeEpoch: 'current',
              signer: device.ledgerSigner,
              ledger: () => verified.current(),
              readEpochKey: (epoch) => history.read(epoch)
            }).pipe(Effect.provideService(VerifiedLedger, verified), Scope.provide(scope))
            bindings.set(descriptor.resource, value)
          }
          return value
        })
        const checkBytes = (value: Uint8Array, max: number) =>
          value instanceof Uint8Array && value.byteLength <= max
        const seal = Effect.fnUntraced(function* (input: E2eeContentSeal) {
          if (
            !input ||
            !Number.isSafeInteger(input.epoch) ||
            input.epoch < 0 ||
            !['update_batch', 'snapshot'].includes(input.context?.kind) ||
            (input.room?.kind === 'roost' && input.context?.kind === 'snapshot') ||
            !(input.plaintext instanceof Uint8Array) ||
            !checkBytes(input.additionalData, 65536)
          )
            return yield* fail('invalid-input')
          // A future hint must fail for catch-up, never silently downgrade.
          const view = yield* verified.current()
          if (input.epoch > view.inspectState().epoch.number) return yield* fail('invalid-ledger')
          const provider = yield* binding(input.room)
          return yield* provider.seal({ ...input, additionalData: () => input.additionalData })
        })
        const openContent = Effect.fnUntraced(function* (input: E2eeContentOpen) {
          if (
            !input ||
            (input.room?.kind === 'roost' && input.context?.kind === 'snapshot') ||
            !(input.sealed instanceof Uint8Array) ||
            !checkBytes(input.header, 512) ||
            !checkBytes(input.additionalData, 65536)
          )
            return yield* fail('invalid-input')
          const provider = yield* binding(input.room)
          return yield* provider.open(input).pipe(
            Effect.catchIf(
              (error): error is ContentError =>
                error instanceof ContentError &&
                (error.code === 'missing-read-key' || error.code === 'unauthorized'),
              (error) => keyPending(input, error)
            )
          )
        })
        /**
         * Retryable when this device is a current member device and either its own
         * verified ledger proves the frame's epoch exists while the installed key store
         * genuinely lacks it (a rotation not received yet), or the frame is within
         * {@link LEDGER_LOOKAHEAD_EPOCHS} ahead of, or at, the verified epoch while its
         * epoch or signer is not in the local ledger yet: Streams delivered it before the
         * slower ledger feed. The renderer's single bounded refresh then catches up and
         * retries once. Malformed frames, older unknown authors, epochs further ahead,
         * unreadable keys and access loss keep the original failure.
         */
        const keyPending = Effect.fnUntraced(function* (
          input: E2eeContentOpen,
          original: ContentError
        ) {
          const model = encryptedContentRoom(workspaceId, input.room).model
          const snapshot = input.context?.kind === 'snapshot'
          if (model === 'roost' && snapshot) return yield* original
          const metadata = inspectContentFrame(
            input.sealed,
            model === 'loro'
              ? snapshot
                ? 'doc-snapshot'
                : 'doc-update'
              : model === 'roost'
                ? 'roost-update'
                : snapshot
                  ? 'flock-snapshot'
                  : 'flock-update'
          )
          if (Result.isFailure(metadata)) return yield* original
          const state = (yield* verified.current()).inspectState()
          const own = deviceByTransportKey(state, device.publicKey)
          if (!own || !state.members.has(hex(own.membershipId.toBytes()))) return yield* original
          const epoch = metadata.success.epoch
          if (ledgerLag(original.code, epoch, state.epoch.number)) return yield* fail('key-pending')
          if (original.code === 'unauthorized' || epoch > state.epoch.number) return yield* original
          const checked = yield* Effect.result(keys.check(epoch))
          return yield* Result.isFailure(checked) && checked.failure.reason === 'missing-key'
            ? fail('key-pending')
            : original
        })
        let upgradeRequiredAt: number | undefined
        let retainedWriteEpoch: number | undefined
        const status = Effect.fnUntraced(function* (): Effect.fn.Return<
          E2eeRuntimeStatus,
          unknown
        > {
          const state = yield* feed.current()
          const publicState = state.view.inspectState()
          const saved = yield* Effect.fromResult(exportVerifiedState(state.view))
          const ownDevice = deviceByTransportKey(publicState, device.publicKey)
          const continuityPending = pending(state.view)
          const stopped = (yield* verified.upgradeRequired()) ?? upgradeRequiredAt
          if (!continuityPending && stopped === undefined) yield* verified.current()
          const checked = continuityPending
            ? Result.fail(new InstalledKeyError({ reason: 'missing-key' }))
            : yield* Effect.result(keys.check(publicState.epoch.number))
          if (
            Result.isFailure(checked) &&
            checked.failure.reason !== 'missing-key' &&
            checked.failure.reason !== 'unauthorized' &&
            ![
              'corrupt',
              'native-failed',
              'binding-mismatch',
              'commitment-mismatch',
              'storage'
            ].includes(checked.failure.reason)
          )
            return yield* checked.failure
          let writeEpoch: number | null = Result.isSuccess(checked)
            ? publicState.epoch.number
            : null
          if (
            !continuityPending &&
            Result.isFailure(checked) &&
            checked.failure.reason !== 'unauthorized'
          ) {
            for (
              let candidate = retainedWriteEpoch ?? publicState.epoch.number - 1;
              candidate >= 0;
              candidate -= 1
            ) {
              const packet = epochHistoryPacket(state.view, candidate)
              if (Result.isFailure(packet) || packet.success.abandoned) continue
              const older = yield* Effect.result(keys.check(candidate))
              if (Result.isSuccess(older)) {
                writeEpoch = candidate
                break
              }
              if (older.failure.reason === 'unauthorized') break
              if (older.failure.reason === 'closed' || older.failure.reason === 'rollback')
                return yield* older.failure
            }
          }
          if (writeEpoch !== null) retainedWriteEpoch = writeEpoch
          return {
            writeEpoch,
            workspaceId,
            genesisHash: creation.genesisHash,
            length: state.view.length,
            headHash: hex(state.view.head.toBytes()),
            stateDigest: hex(saved.stateDigest.toBytes()),
            position: state.bootstrap ? null : state.offset,
            epoch: publicState.epoch.number,
            rotationRequired: publicState.epoch.rotationRequired,
            signingPublicKey: hex(device.publicKey.toBytes()),
            deviceId: hex(device.deviceId),
            membershipId: ownDevice ? hex(ownDevice.membershipId.toBytes()) : null,
            memberRole: ownDevice
              ? (publicState.members.get(hex(ownDevice.membershipId.toBytes()))?.role ?? null)
              : null,
            deviceKind: ownDevice?.kind ?? null,
            hasCurrentKey: Result.isSuccess(checked),
            hasDeviceCredential: Result.isSuccess(
              yield* Effect.result(options.bootstrap.deviceCredential(workspaceId))
            ),
            continuityPending,
            ...(stopped === undefined ? {} : { upgradeRequiredAt: stopped })
          }
        })
        const ledgerView = Effect.fnUntraced(function* () {
          const current = yield* status()
          const state = yield* feed.current()
          const exported = yield* Effect.fromResult(exportVerifiedState(state.view))
          const recordsHex = yield* sql(() => rows().map((row) => hex(row.record)))
          return {
            status: current,
            stateHex: hex(exported.bytes),
            recordsHex,
            recordPositions: yield* sql(() => rows().map((row) => row.position))
          }
        })
        const ingest = Effect.fnUntraced(function* (page: E2eeWorkspaceHistoryPage) {
          const state = yield* feed.current()
          const start = state.bootstrap ? 0 : state.view.length
          const bootstrapGenesisSuffix =
            state.bootstrap &&
            state.view.length === 1 &&
            page?.startIndex === 1 &&
            Array.isArray(page?.recordsHex) &&
            page.recordsHex.length > 0
          if (
            !page ||
            page.workspaceId !== workspaceId ||
            page.genesisHash !== creation.genesisHash ||
            !Number.isSafeInteger(page.startIndex) ||
            page.startIndex < 0 ||
            (!bootstrapGenesisSuffix && page.startIndex > start) ||
            (retainedOrigin !== undefined && page.startIndex < initialCount) ||
            !Array.isArray(page.recordsHex) ||
            page.recordsHex.length > E2EE_HISTORY_MAX_PAGE_RECORDS ||
            !Number.isSafeInteger(page.checkpoint?.length) ||
            page.checkpoint.length < page.startIndex ||
            !/^[0-9a-f]{64}$/.test(page.checkpoint.headHash)
          )
            return yield* fail('invalid-input')
          const records = yield* sql(() =>
            page.recordsHex.map((value) => {
              if (typeof value !== 'string' || value.length > 16384) throw fail('invalid-input')
              return unhex(value)
            })
          )
          const length = page.startIndex + records.length
          if (
            length > page.checkpoint.length ||
            (page.nextCursor === null) !== (length === page.checkpoint.length)
          )
            return yield* fail('invalid-input')
          const lastKnown =
            records.length === 0 && length < start
              ? yield* sql(() =>
                  db.prepare('SELECT record FROM records WHERE position=?').get(length - 1)
                )
              : undefined
          const head = records.length
            ? hashRecordBytes(records[records.length - 1]!)
            : lastKnown
              ? hashRecordBytes(lastKnown.record as Uint8Array)
              : state.view.head
          if (length === page.checkpoint.length && hex(head.toBytes()) !== page.checkpoint.headHash)
            return yield* fail('invalid-ledger')
          // Validate locator binding without treating it as cryptographic authority.
          if (
            typeof page.position !== 'string' ||
            !page.position.startsWith(`p1:${workspaceId}:${length}:`)
          )
            return yield* fail('invalid-input')
          // A second window may have already verified this page. Only compare
          // against the verified prefix, never against unverified journal suffixes.
          const overlap = Math.max(0, Math.min(length, start) - page.startIndex)
          if (overlap > 0) {
            const known = yield* sql(
              () =>
                db
                  .prepare(
                    'SELECT position,record,locator FROM records WHERE position>=? AND position<? ORDER BY position'
                  )
                  .all(page.startIndex, page.startIndex + overlap) as unknown as HistoryRow[]
            )
            const floor =
              checkpointOrigin?.origin.kind === 'checkpoint'
                ? checkpointOrigin.origin.checkpoint.join.position
                : 0
            const expectedKnown = Math.max(
              0,
              Math.min(length, start) - Math.max(page.startIndex, floor)
            )
            if (
              known.filter((row) => row.position >= floor).length !== expectedKnown ||
              known.some(
                (row) => !Buffer.from(row.record).equals(records[row.position - page.startIndex]!)
              )
            )
              return yield* fail('local-evidence-conflict')
          }
          if (page.checkpoint.length <= start) {
            const known = yield* sql(() =>
              db
                .prepare('SELECT record FROM records WHERE position=?')
                .get(page.checkpoint.length - 1)
            )
            if (
              page.checkpoint.length === initialCount
                ? hex(initialPoint.head.toBytes()) !== page.checkpoint.headHash
                : !known ||
                  hex(hashRecordBytes(known.record as Uint8Array).toBytes()) !==
                    page.checkpoint.headHash
            )
              return yield* fail('local-evidence-conflict')
          }
          if (page.startIndex < start && length <= start) return yield* status()
          if (minimumPin && page.checkpoint.length < minimumPin.length)
            return yield* fail('local-evidence-conflict')
          const accepted = yield* Effect.result(
            feed.accept(
              {
                requestOffset: state.offset,
                nextOffset: page.position,
                records: bootstrapGenesisSuffix
                  ? [creation.record, ...records]
                  : records.slice(overlap),
                upToDate: page.nextCursor === null
              },
              { head, length }
            )
          )
          if (Result.isFailure(accepted)) {
            const halt = upgradeHaltOf(accepted.failure)
            if (halt) {
              upgradeRequiredAt = halt.position
              yield* pins.upgradeRequired.record(halt).pipe(Effect.mapError(pinFailure))
              return yield* status()
            }
            return yield* accepted.failure
          }
          if (!pending((yield* feed.current()).view)) {
            const view = yield* verified.current()
            minimumPin = { head: view.head, length: view.length }
          }
          if (!pending((yield* feed.current()).view) && length - compactedAt >= 64) {
            const compacted = yield* Effect.result(
              Effect.gen(function* () {
                const origin = yield* feed
                  .rebase()
                  .pipe(Effect.provideService(VerifiedLedger, verified))
                yield* sql(() =>
                  db
                    .prepare('UPDATE cache SET origin=? WHERE id=1')
                    .run(JSON.stringify(savedOrigin(origin.state, origin.offset)))
                )
              })
            )
            if (Result.isFailure(compacted)) {
              yield* Effect.sync(() =>
                console.warn('[E2EE] Ledger compaction pending', {
                  code: 'e2ee_ledger_compaction_pending'
                })
              ).pipe(Effect.ignoreCause)
            }
            compactedAt = length
          }
          return yield* status()
        })
        const managementState = Effect.fnUntraced(function* () {
          const view = yield* verified.current()
          const state = view.inspectState(),
            ownKey = hex(device.publicKey.toBytes())
          const self = deviceByTransportKey(state, ownKey),
            member = self && state.members.get(hex(self.membershipId.toBytes()))
          const continuation = yield* Effect.result(
            Effect.gen(function* () {
              const local = yield* localManagement()
              const active = yield* Context.get(local, EpochCandidateStore).active()
              const pendingSubmission = yield* Context.get(local, SubmissionJournal).load(genesis)
              return !!active || !!pendingSubmission.record
            })
          )
          const mayRotate =
            self?.kind === 'personal' && (member?.role === 'owner' || member?.role === 'admin')
          const personalCounts = new Map<string, number>()
          const recoveryMembers = new Set<string>()
          for (const device of state.devices.values()) {
            const membership = hex(device.membershipId.toBytes())
            if (device.kind === 'personal')
              personalCounts.set(membership, (personalCounts.get(membership) ?? 0) + 1)
            if (device.kind === 'recovery') recoveryMembers.add(membership)
          }
          return {
            epoch: state.epoch.number,
            rotationRequired: state.epoch.rotationRequired,
            // A command still before its first candidate write is an update too.
            updatePending: !!managing || Result.isFailure(continuation) || continuation.success,
            updateInProgress: !!managing,
            ...(Result.isFailure(continuation)
              ? { recoveryIssue: 'candidate-unavailable' as const }
              : {}),
            mayRotate,
            devices: [...state.devices.values()].map((entry) => ({
              key: transportKeyHex(entry),
              deviceId: hex(entry.deviceId.toBytes()),
              kind: entry.kind,
              cryptoUserId: hex(
                state.members.get(hex(entry.membershipId.toBytes()))!.userId.toBytes()
              ),
              recoveryDeviceAvailable: recoveryMembers.has(hex(entry.membershipId.toBytes())),
              requiresRecoveryConfirmation:
                entry.kind === 'personal' &&
                personalCounts.get(hex(entry.membershipId.toBytes())) === 1,
              machineId: entry.machineId ?? null,
              self: transportKeyHex(entry) === ownKey,
              mayRevokeAndRotate:
                mayRotate &&
                entry.kind !== 'recovery' &&
                !!self &&
                transportKeyHex(entry) !== ownKey &&
                entry.membershipId.equals(self.membershipId),
              mayRevoke: Result.isSuccess(
                checkLedgerCommand(view, Result.getOrThrow(Bytes.deviceId(device.deviceId)), {
                  _tag: 'RevokeDevice',
                  target: entry.deviceId
                })
              )
            }))
          }
        })
        const refreshManagementHistory = (readHistory: DesktopE2eeManagementRemote['history']) =>
          Effect.gen(function* () {
            const after = (yield* status()).position ?? undefined
            let cursor: string | undefined
            let expectedStart: number | undefined
            while (true) {
              if (closing) return yield* fail('closed')
              const page = yield* readHistory({
                workspaceId,
                ...(cursor
                  ? { cursor }
                  : {
                      limit: E2EE_HISTORY_MAX_PAGE_RECORDS,
                      ...(after ? { after } : { fromIndex: 0 })
                    })
              })
              if (expectedStart !== undefined && page.startIndex !== expectedStart) {
                return yield* fail('invalid-ledger')
              }
              expectedStart = page.startIndex + page.recordsHex.length
              if (expectedStart > page.checkpoint.length) {
                return yield* fail('invalid-ledger')
              }
              const stateAfter = yield* serial.withPermit(
                Effect.suspend(() =>
                  closing
                    ? Effect.fail(fail('closed'))
                    : ingest(page).pipe(Effect.andThen(feed.current()))
                )
              )
              if (!page.nextCursor) {
                if (
                  expectedStart !== page.checkpoint.length ||
                  stateAfter.view.length !== page.checkpoint.length ||
                  hex(stateAfter.view.head.toBytes()) !== page.checkpoint.headHash
                )
                  return yield* fail('invalid-ledger')
                return undefined
              }
              if (!page.recordsHex.length || page.nextCursor === cursor)
                return yield* fail('invalid-ledger')
              cursor = page.nextCursor
            }
          })
        const manage = Effect.fnUntraced(function* (
          command: DesktopE2eeManagementCommand,
          remote: (signal: AbortSignal, feed: E2eeManagementFeed) => DesktopE2eeManagementRemote
        ) {
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (closing) return yield* fail('closed')
              if (managing) return yield* fail('management_pending')
              const done = Deferred.makeUnsafe<void, unknown>()
              managing = done
              currentManagementRemote = remote(networkAbort.signal, {
                // A pending rotation can still refer to the head before a later revocation.
                positionFor: (base) =>
                  status().pipe(
                    Effect.map((value) =>
                      value.length === base.length && value.headHash === hex(base.head.toBytes())
                        ? (value.position ?? undefined)
                        : undefined
                    )
                  ),
                ingest: (page) =>
                  serial.withPermit(
                    Effect.suspend(() => (closing ? Effect.fail(fail('closed')) : ingest(page)))
                  )
              })
              return yield* Effect.gen(function* () {
                if (!manager)
                  manager = yield* makeDesktopE2eeManagement({
                    directory,
                    stores: yield* localManagement(),
                    db,
                    genesis,
                    device,
                    custody,
                    verified,
                    installed: keys,
                    current: () => feed.current(),
                    ports: {
                      log: {
                        read: (anchor) => currentManagementRemote!.log.read(anchor),
                        ...(currentManagementRemote!.log.readFrom
                          ? {
                              readFrom: (anchor, base) =>
                                currentManagementRemote!.log.readFrom!(anchor, base)
                            }
                          : {}),
                        ...(currentManagementRemote!.log.observe
                          ? {
                              observe: (point) => currentManagementRemote!.log.observe!(point)
                            }
                          : {}),
                        appendCas: (anchor, point, source, evidence) =>
                          currentManagementRemote!.log.appendCas(anchor, point, source, evidence)
                      },
                      staging: (roundId) => ({
                        stageGroup: (group) =>
                          currentManagementRemote!.staging(roundId).stageGroup(group),
                        readGroup: (key) =>
                          currentManagementRemote!.staging(roundId).readGroup(key),
                        deleteGroup: (key, occupied) =>
                          currentManagementRemote!.staging(roundId).deleteGroup(key, occupied)
                      }),
                      // Admitted work never re-enters the account lock. Local ingest
                      // failures retain this owner instead of awaiting its own close.
                      refresh: () =>
                        refreshManagementHistory((request) =>
                          currentManagementRemote!.history(request)
                        ),
                      receive: () =>
                        Effect.gen(function* () {
                          const latest = (yield* verified.current()).inspectState().epoch.number
                          const installedCurrent = yield* Effect.result(keys.check(latest))
                          if (Result.isFailure(installedCurrent))
                            yield* keyRound(
                              () => currentManagementRemote!.mailbox(),
                              () => currentManagementRemote!.staging(),
                              () => currentManagementRemote!.history
                            )
                          // A later installed epoch can restore an older pending publication key.
                          yield* Context.get(historyContext, InstalledEpochHistory).recover()
                        }).pipe(Effect.asVoid)
                    }
                  }).pipe(Scope.provide(scope))
                return yield* restore(manager(command))
              }).pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    currentManagementRemote = undefined
                    managing = undefined
                  }).pipe(
                    Effect.andThen(
                      Deferred.done(
                        done,
                        Exit.isSuccess(exit) ? Exit.succeed(undefined) : Exit.failCause(exit.cause)
                      )
                    )
                  )
                )
              )
            })
          )
        })
        /** Bind recovery to this workspace's verified ledger, signer and installed keys.
         * The trust checkpoint comes from the ledger this device has verified. */
        const recoveryOwner = Effect.fnUntraced(function* (ports: DesktopWorkspaceRecoveryPorts) {
          const view = (yield* feed.current()).view
          const self = deviceByTransportKey(view.inspectState(), device.publicKey)
          if (!self) return yield* fail('device_revoked')
          return yield* makeWorkspaceRecovery({
            ...ports,
            genesis,
            membershipId: self.membershipId,
            personalSigner: device.ledgerSigner,
            ledger: () => feed.current().pipe(Effect.map((current) => current.view)),
            installed: keys,
            trust: {
              source: 'desktop verified ledger',
              genesisRecord: creation.record,
              head: hex(view.head.toBytes()),
              length: view.length
            }
          })
        })
        const abandonRecovery = Effect.fnUntraced(function* (
          ports: Pick<DesktopWorkspaceRecoveryPorts, 'local' | 'submitOriginal'> & {
            readonly vaultId: string
          }
        ) {
          const view = (yield* feed.current()).view
          const self = deviceByTransportKey(view.inspectState(), device.publicKey)
          if (!self) return yield* fail('device_revoked')
          return yield* abandonWorkspaceRecovery({
            ...ports,
            genesis,
            membershipId: self.membershipId,
            personalSigner: device.ledgerSigner,
            ledger: () => feed.current().pipe(Effect.map((current) => current.view)),
            genesisRecord: creation.record
          })
        })
        const installRecoveredKeys = Effect.fnUntraced(function* (
          recovered: readonly (readonly [number, Bytes.EpochKey])[]
        ) {
          for (const [epoch, key] of recovered) yield* keys.saveAndReload(epoch, key)
        })
        const hasVerifiedTipEntry = (tip: {
          readonly head: Bytes.RecordHash
          readonly length: number
        }) =>
          Effect.map(feed.current(), (state) =>
            Result.getOrElse(hasVerifiedTip(state.view, tip), () => false)
          )
        return {
          installRecoveredKeys,
          hasVerifiedTip: hasVerifiedTipEntry,
          recoveryOwner,
          abandonRecovery,
          manage,
          managementState,
          scope,
          pairing,
          remotePairing,
          personalPairing,
          memberApprovals,
          status,
          upgradeHalt: () =>
            Effect.map(
              verified.upgradeRequired(),
              (stopped) => stopped ?? upgradeRequiredAt ?? null
            ),
          ledgerView,
          writerPrefix: () =>
            Effect.gen(function* () {
              const record = yield* signWriterPrefix(yield* verified.current(), device.ledgerSigner)
              return record
                ? {
                    workspaceId,
                    requestId: `prefix-${randomUUID()}`,
                    recordHex: hex(record)
                  }
                : null
            }),
          ingest,
          observe,
          seal,
          openContent,
          rpc,
          signIntent,
          iroh,
          sharing,
          refreshSharingLedger: refreshManagementHistory,
          /** Machines of other active members in this device's verified ledger: the
           * targets whose sharing policy a dispatch from here must authorize. */
          sharedMachineTargets: () =>
            Effect.map(verified.current(), (view) => {
              const state = view.inspectState()
              const own = deviceByTransportKey(state, device.publicKey)
              if (!own || !state.members.has(hex(own.membershipId.toBytes()))) return []
              const self = hex(own.membershipId.toBytes())
              return [...state.devices.values()].flatMap((entry) =>
                entry.kind === 'machine' &&
                entry.machineId &&
                hex(entry.membershipId.toBytes()) !== self &&
                state.members.has(hex(entry.membershipId.toBytes()))
                  ? [entry.machineId]
                  : []
              )
            }),
          // Same selection as KeyDistributor: an admitted device (deviceId hex) of an active member.
          keyDeliveryTarget: (device: string) =>
            Effect.map(verified.current(), (view) => {
              const state = view.inspectState()
              const admitted =
                state.devices.get(device as DeviceIdHex) ?? deviceByTransportKey(state, device)
              return Boolean(admitted && state.members.has(hex(admitted.membershipId.toBytes())))
            }),
          accountAdmissionOriginal: (row: { possessionEvidence: Uint8Array }) =>
            Effect.gen(function* () {
              const view = yield* verified.current()
              const records = yield* sql(() => rows().map((item) => new Uint8Array(item.record)))
              return yield* Effect.fromResult(
                originalAccountAdmission({
                  view,
                  signer: device.ledgerSigner.deviceId,
                  possessionEvidence: row.possessionEvidence,
                  records
                })
              )
            }),
          accountAdmissionInstallable: (record: Uint8Array) =>
            Effect.map(verified.current(), (view) => {
              const decoded = decodeRecord(record)
              if (
                Result.isFailure(decoded) ||
                decoded.success.body.type !== 'ordinary' ||
                decoded.success.body.operation.type !== 'admitDevice' ||
                decoded.success.body.operation.kind !== 'personal' ||
                !Result.getOrElse(hasVerifiedRecordHash(view, hashRecordBytes(record)), () => false)
              )
                return false
              const state = view.inspectState()
              const target = state.devices.get(
                deviceIdHex(deviceIdOf(decoded.success.body.operation.keyBundle))
              )
              const own = state.devices.get(deviceIdHex(device.ledgerSigner.deviceId))
              const signer = historicalDeviceIdentity(view, decoded.success.body.signer)
              return Boolean(
                target?.kind === 'personal' &&
                own?.kind === 'personal' &&
                Result.isSuccess(signer) &&
                target.membershipId.equals(own.membershipId) &&
                target.membershipId.equals(signer.success.memberInstance) &&
                state.members.has(hex(target.membershipId.toBytes()))
              )
            }),
          // Local half of delivery evidence: a code when this device cannot have sent the
          // current key to `device`, else the slot to confirm remotely outside the lock.
          keyDeliveryEvidence: (recipient: string) =>
            Effect.gen(function* () {
              const view = yield* verified.current()
              const state = view.inspectState()
              const admitted = state.devices.get(recipient as DeviceIdHex)
              if (!admitted || !state.members.has(hex(admitted.membershipId.toBytes())))
                return 'e2ee_admission_not_ingested'
              // KeyDistributor's sender eligibility: a non-recovery device of an active member.
              const own = deviceByTransportKey(state, device.publicKey)
              if (
                !own ||
                own.kind === 'recovery' ||
                !state.members.has(hex(own.membershipId.toBytes()))
              )
                return 'e2ee_key_sender_ineligible'
              const epoch = state.epoch.number
              if (Result.isFailure(yield* Effect.result(keys.check(epoch))))
                return 'e2ee_key_unavailable'
              return { genesis: hex(genesis.toBytes()), epoch, signal: networkAbort.signal }
            }),
          keyRound,
          /**
           * Same-member machine ownership proven solely from the local verified
           * ledger (independent of remote sharing policy storage), matching
           * `authorizeOwner` so owned-machine reads and search stay instant and
           * work offline.
           */
          ownedMachineSessionView: (machineId: string) =>
            Effect.map(
              verified.current(),
              (view): import('@lody/platform').E2eeMachineSharingView | null => {
                const state = view.inspectState()
                const own = deviceByTransportKey(state, device.publicKey)
                if (!own) return null
                const ownMembershipId = hex(own.membershipId.toBytes())
                if (!state.members.has(ownMembershipId)) return null
                const machines = [...state.devices.values()].filter(
                  (entry) => entry.kind === 'machine' && entry.machineId === machineId
                )
                if (machines.length !== 1) return null
                const machine = machines[0]!
                const ownerMembershipId = hex(machine.membershipId.toBytes())
                if (ownerMembershipId !== ownMembershipId) return null
                return {
                  machineId,
                  ownerMembershipId,
                  generation: '',
                  head: null,
                  sharedWithTeam: false,
                  projects: [],
                  sessions: [],
                  canManage: own.kind === 'personal',
                  signer: null,
                  needsResign: false,
                  removed: false,
                  unavailable: true
                }
              }
            ),
          /**
           * Installs this device's verified state into the native engine keyring
           * (core EngineKeyringSync). The derived P-384 device key reaches
           * `installDeviceSigner` only through custody's purpose-limited
           * `withEngineDeviceKey` and is wiped after it.
           */
          syncEngineKeyring: (sink: DesktopEngineKeyringSink) =>
            Effect.scoped(
              Effect.flatMap(
                Layer.build(
                  EngineKeyringSync.layer.pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        Layer.succeed(WorkspaceScope, { genesis }),
                        Layer.succeed(DeviceIdentity, {
                          signer: device,
                          ledgerSigner: device.ledgerSigner,
                          encryptionKeyPair: device.encryption
                        }),
                        Layer.succeed(VerifiedLedger, verified),
                        Layer.succeed(InstalledEpochHistory, history),
                        Layer.succeed(EngineKeyringSink, {
                          ...sink,
                          installSigner: () =>
                            custody
                              .withEngineDeviceKey(
                                genesis,
                                device.publicKey,
                                ({ deviceId, signingKey }) =>
                                  sink.installDeviceSigner(deviceId, signingKey)
                              )
                              .pipe(
                                Effect.asVoid,
                                Effect.mapError(
                                  (cause) =>
                                    new EngineKeyringSinkError({
                                      operation: 'installSigner',
                                      cause
                                    })
                                )
                              )
                        })
                      )
                    )
                  )
                ),
                (built) => Context.get(built, EngineKeyringSync).sync()
              )
            ),
          prepareKeyDelivery,
          signForkClaimResolution: (input: {
            readonly targetMachineDeviceIdHex: string
            readonly conflictSignerDeviceIdHex: string
            readonly conflictPosition: number
            readonly localHeadHex: string
            readonly claimedHeadHex: string
            readonly requestIdHex?: string
          }) =>
            Effect.gen(function* () {
              const stopped = (yield* verified.upgradeRequired()) ?? upgradeRequiredAt
              if (stopped !== undefined) return yield* fail('upgrade-required')
              const targetMachineDeviceId = yield* Effect.fromResult(
                Bytes.deviceId(unhex(input.targetMachineDeviceIdHex))
              )
              const conflictSignerDeviceId = yield* Effect.fromResult(
                Bytes.deviceId(unhex(input.conflictSignerDeviceIdHex))
              )
              const localHead = yield* Effect.fromResult(
                Bytes.recordHash(unhex(input.localHeadHex))
              )
              const claimedHead = yield* Effect.fromResult(
                Bytes.recordHash(unhex(input.claimedHeadHex))
              )
              const requestId = yield* Effect.fromResult(
                Bytes.requestId(
                  input.requestIdHex
                    ? unhex(input.requestIdHex)
                    : crypto.getRandomValues(new Uint8Array(16))
                )
              )
              const envelope = yield* signForkClaimResolution({
                workspaceId,
                genesis,
                targetMachineDeviceId,
                conflictSignerDeviceId,
                conflictPosition: input.conflictPosition,
                localHead,
                claimedHead,
                requestId,
                signer: device.ledgerSigner
              })
              return { envelopeHex: hex(envelope) }
            }),
          stop,
          isClosing: () => closing,
          close: closeEntry,
          restartRequired: () => closeFailed
        }
      }).pipe(Scope.provide(scope))
      const result = yield* Effect.result(make)
      if (Result.isFailure(result)) {
        yield* Scope.close(scope, Exit.void)
        return yield* Effect.fail(result.failure)
      }
      entries.set(workspaceId, result.success)
      return result.success
    })
    const run = <A, E, R>(work: Effect.Effect<A, E, R>) =>
      Effect.uninterruptible(
        serial.withPermit(
          Effect.suspend(() => (stopping ? Effect.fail(fail('closed')) : boundary(work)))
        )
      )
    const beginCloseWorkspace = (
      workspaceId: string,
      closeOptions?: { readonly detachNative?: boolean }
    ) =>
      run(
        Effect.sync(() => {
          if (closeOptions?.detachNative !== false) options.onBeginCloseWorkspace?.(workspaceId)
          const entry = entries.get(workspaceId)
          if (!entry) return Effect.void
          entry.stop()
          return Effect.gen(function* () {
            yield* entry.close
            yield* serial.withPermit(
              Effect.sync(() => {
                if (entries.get(workspaceId) === entry) entries.delete(workspaceId)
              })
            )
          })
        })
      )
    // An opener arriving while a released reader's entry still drains joins that
    // actual close (memoized by the entry) instead of failing `closed`; a failed
    // close keeps its restart-required fence and is never awaited again.
    const pendingClose = (workspaceId: string) =>
      run(
        Effect.sync(() => {
          const entry = entries.get(workspaceId)
          if (!entry || !entry.isClosing() || entry.restartRequired()) return undefined
          return Effect.gen(function* () {
            yield* entry.close
            yield* serial.withPermit(
              Effect.sync(() => {
                if (entries.get(workspaceId) === entry) entries.delete(workspaceId)
              })
            )
          })
        })
      )
    const closeWorkspace = (workspaceId: string) =>
      Effect.flatMap(beginCloseWorkspace(workspaceId), (work) => work)
    const close = Effect.gen(function* () {
      stopping = true
      const owners = yield* serial.withPermit(
        Effect.sync(() => {
          const active = [...entries.values()]
          for (const entry of active) entry.stop()
          return active
        })
      )
      const results = yield* Effect.forEach(owners, (entry) => Effect.exit(entry.close), {
        concurrency: 'unbounded'
      })
      const failed = results.find(Exit.isFailure)
      if (failed && Exit.isFailure(failed)) return yield* Effect.failCause(failed.cause)
      return entries.clear()
    })
    yield* Effect.addFinalizer(() => close.pipe(Effect.orDie))
    function withPairing<A>(
      workspaceId: string,
      work: (pairing: ReturnType<typeof makeDesktopLocalPairing>) => Effect.Effect<A, unknown>
    ) {
      return run(
        Effect.suspend(() => {
          const entry = entries.get(workspaceId)
          if (!entry || entry.isClosing()) return Effect.fail(fail('closed'))
          return work(entry.pairing).pipe(
            Effect.mapError((error) => {
              const code = (error as { code?: string })?.code
              return fail(
                code === 'conflict' ||
                  code === 'corrupt' ||
                  code === 'storage' ||
                  code === 'local-evidence-conflict'
                  ? code
                  : 'invalid-input'
              )
            })
          )
        })
      )
    }
    // Entries whose shared-machine grants were already warmed once.
    const prewarmedSharing = new WeakSet<object>()
    const withSharingHistory = (
      entry: {
        refreshSharingLedger: (
          read: DesktopE2eeManagementRemote['history']
        ) => Effect.Effect<void, unknown>
      },
      workspaceId: string,
      remote: SharingRemote,
      readHistory?: DesktopE2eeManagementRemote['history']
    ): SharingRemote => ({
      ...remote,
      ...(readHistory
        ? {
            refreshLedger: () =>
              entry.refreshSharingLedger((request) =>
                Effect.flatMap(options.bootstrap.deviceCredential(workspaceId), (credential) =>
                  readHistory({ ...request, credential })
                )
              )
          }
        : {})
    })
    return {
      remoteMachineOffer: (
        workspaceId: string,
        args: { accountId: string; deploymentUrl: string; ingressUrl: string }
      ) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.remotePairing.offer(args))),
      stageRemoteMachine: (
        workspaceId: string,
        session: string,
        material: LocalE2eePrepareResponse
      ) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.remotePairing.stage(session, material)
          )
        ),
      approveRemoteMachine: (workspaceId: string, session: string, summary: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.remotePairing.approve(session, summary)
          )
        ),
      confirmRemoteMachine: (workspaceId: string, session: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.remotePairing.confirmed(session)
          )
        ),
      retireRemoteMachine: (workspaceId: string, session: string, noAdmissionReserved: boolean) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.remotePairing.retire(session, noAdmissionReserved)
          )
        ),
      managementState: (workspaceId: string) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.managementState())),
      manage: (
        workspaceId: string,
        command: DesktopE2eeManagementCommand,
        ports: (signal: AbortSignal, feed: E2eeManagementFeed) => DesktopE2eeManagementRemote
      ) =>
        Effect.flatMap(run(openWorkspace(workspaceId)), (entry) =>
          entry.manage(command, ports)
        ).pipe(
          Effect.mapError((error) => {
            rememberDesktopE2eeFailure('workspace-management', error)
            if (error instanceof DesktopE2eeRuntimeError) return error
            const rateLimited = selfServiceRateLimit(error)
            if (rateLimited) return fail('self_service_rate_limited', rateLimited.retryAt)
            if (error instanceof MachineSharingError) return fail(error.code)
            if (
              error instanceof Error &&
              ['e2ee_machine_not_owned', 'e2ee_machine_not_shared'].includes(error.message)
            )
              return fail(
                error.message === 'e2ee_machine_not_owned'
                  ? 'machine_not_owned'
                  : 'machine_not_shared'
              )
            const cause = (error as { cause?: unknown })?.cause ?? error
            const code = (cause as { code?: string })?.code
            let refusal: unknown = error
            for (let depth = 0; depth < 8 && refusal && typeof refusal === 'object'; depth++) {
              const transferCode = 'code' in refusal ? refusal.code : undefined
              if (
                transferCode === 'workspace_transfer_active_subscription' ||
                transferCode === 'workspace_transfer_payment_required'
              )
                return fail(transferCode)
              refusal = 'cause' in refusal ? refusal.cause : undefined
            }
            if (
              typeof code === 'string' &&
              /e2ee_(?:staging_configuration|projection_corrupt|workspace_rebuild_required|ledger_budget_exceeded|ledger_configuration)/.test(
                code
              )
            )
              return fail('management_operator_required')
            const reason = (error as { reason?: string })?.reason
            return fail(
              reason === 'candidate-missing' || reason === 'corrupt' || reason === 'native-failed'
                ? 'rotation_candidate_unavailable'
                : reason === 'unauthorized'
                  ? 'management_unauthorized'
                  : 'management_retry'
            )
          })
        ),
      memberOffer: (workspaceId: string, mode: 'email' | 'link', expiresAt: number) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.memberApprovals.offer(mode, expiresAt)
          )
        ),
      prepareMemberAdmission: (
        workspaceId: string,
        keyPackageHex: string,
        automatic?: { offer: unknown; now: number }
      ) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.memberApprovals.prepare(keyPackageHex, automatic)
          )
        ),
      memberAdmission: (workspaceId: string, requestId: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.memberApprovals.admission(requestId)
          )
        ),
      inspectMemberAdmission: (workspaceId: string, keyPackageHex: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.memberApprovals.inspect(keyPackageHex)
          )
        ),
      personalPairingOffer: (workspaceId: string) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.personalPairing.offer())),
      cancelPersonalPairing: (workspaceId: string, session: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.personalPairing.cancel(session)
          )
        ),
      retirePersonalPairing: (workspaceId: string, session: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.personalPairing.retire(session)
          )
        ),
      previewPersonalAdmission: (workspaceId: string, requestHex: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.personalPairing.preview(requestHex)
          )
        ),
      /** The record that must precede any directly signed admission (formats-v1 §4.5), or null. */
      prepareWriterPrefix: (workspaceId: string) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.writerPrefix())),
      preparePersonalAdmission: (workspaceId: string, requestHex: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.personalPairing.approve(requestHex)
          )
        ),
      personalInvitation: (workspaceId: string, session: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.personalPairing.invitation(session)
          )
        ),
      signAccountAdmission: (workspaceId: string, row: { possessionEvidence: Uint8Array }) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.personalPairing.signAccount(row)
          )
        ),
      resetLocalPairing: (workspaceId: string, resetId: string) =>
        withPairing(workspaceId, (pairing) => pairing.reset(resetId)),
      localPairingContext: (workspaceId: string) =>
        withPairing(workspaceId, (pairing) => pairing.context()),
      retireSupersededLocalPairing: (
        workspaceId: string,
        session: string,
        retainFailure: (error: unknown) => void
      ) =>
        withPairing(workspaceId, (pairing) =>
          pairing
            .retireSuperseded(session)
            .pipe(Effect.tapError((error) => Effect.sync(() => retainFailure(error))))
        ),
      stageLocalPairing: (workspaceId: string, material: LocalE2eePrepareResponse) =>
        withPairing(workspaceId, (pairing) => pairing.stage(material)),
      approveLocalPairing: (workspaceId: string, session: string) =>
        withPairing(workspaceId, (pairing) => pairing.approve(session)),
      confirmLocalPairing: (workspaceId: string, session: string) =>
        withPairing(workspaceId, (pairing) => pairing.confirmed(session)),
      open: (
        workspaceId: string,
        observed?: ObservedCheckpoint,
        proof?: readonly E2eeWorkspaceHistoryPage[]
      ) =>
        run(Effect.flatMap(openWorkspace(workspaceId, observed, proof), (entry) => entry.status())),
      status: (workspaceId: string) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.status())),
      /** Reads only an already open workspace's halt, outside the host's serial queue. */
      upgradeHalt: (workspaceId: string) =>
        Effect.suspend(() => {
          const entry = entries.get(workspaceId)
          return entry && !entry.isClosing() ? entry.upgradeHalt() : Effect.fail(fail('closed'))
        }),
      // The lookup is serialized locally; mailbox/network work deliberately
      // runs after releasing the host's resource lock.
      keyRound: (
        workspaceId: string,
        mailbox: (signal: AbortSignal) => KeyMailbox['Service'],
        staging?: (signal: AbortSignal) => EpochStagingStore['Service'],
        refreshLedger?: (signal: AbortSignal) => DesktopE2eeManagementRemote['history'],
        mode: KeyRoundMode = 'full',
        recipients?: readonly string[]
      ) =>
        Effect.flatMap(
          run(
            Effect.suspend(() =>
              entries.has(workspaceId)
                ? Effect.succeed(entries.get(workspaceId)!)
                : Effect.fail(fail('closed'))
            )
          ),
          (entry) => entry.keyRound(mailbox, staging, refreshLedger, mode, recipients)
        ).pipe(verifiedChange(workspaceId)),
      /** Fetch and install this device's current key only (no report flush, distribution or
       * repair), under the same single-flight as keyRound. A joining member uses it to reach
       * ready, then hands the remaining work to a full round. */
      receiveKeys: (
        workspaceId: string,
        mailbox: (signal: AbortSignal) => KeyMailbox['Service'],
        staging?: (signal: AbortSignal) => EpochStagingStore['Service']
      ) =>
        Effect.flatMap(
          run(
            Effect.suspend(() =>
              entries.has(workspaceId)
                ? Effect.succeed(entries.get(workspaceId)!)
                : Effect.fail(fail('closed'))
            )
          ),
          (entry) => entry.keyRound(mailbox, staging, undefined, 'receive')
        ).pipe(verifiedChange(workspaceId)),
      /** Reconcile and send this device's deliveries only, under the keyRound single-flight. */
      distributeKeys: (
        workspaceId: string,
        mailbox: (signal: AbortSignal) => KeyMailbox['Service'],
        recipients?: readonly string[]
      ) =>
        Effect.flatMap(
          run(
            Effect.suspend(() =>
              entries.has(workspaceId)
                ? Effect.succeed(entries.get(workspaceId)!)
                : Effect.fail(fail('closed'))
            )
          ),
          (entry) => entry.keyRound(mailbox, undefined, undefined, 'distribute', recipients)
        ),
      /** An open entry only; the engine requests run outside the host lock, like keyRound. */
      syncEngineKeyring: (workspaceId: string, sink: DesktopEngineKeyringSink) =>
        Effect.flatMap(
          run(
            Effect.suspend(() =>
              entries.has(workspaceId)
                ? Effect.succeed(entries.get(workspaceId)!)
                : Effect.fail(fail('closed'))
            )
          ),
          (entry) => entry.syncEngineKeyring(sink)
        ),
      seal: (workspaceId: string, input: E2eeContentSeal) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.seal(input))),
      openContent: (workspaceId: string, input: E2eeContentOpen) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.openContent(input))),
      // Read only an existing entry. Unlike status/readMachineSharing this never
      // calls openWorkspace, opens storage, refreshes grants or discovers a target.
      inspectCachedState: (workspaceId: string, machineId: string) =>
        run(
          Effect.sync(() => {
            const entry = entries.get(workspaceId)
            return {
              workspaceId,
              machineId,
              entryPresent: Boolean(entry),
              ...(entry?.sharing.inspectCache(machineId) ?? {
                cachedPolicies: 0,
                cachedExecutionGrants: 0
              })
            }
          })
        ),
      readMachineSharing: (
        workspaceId: string,
        machineId: string,
        remote: SharingRemote,
        readHistory?: DesktopE2eeManagementRemote['history']
      ) =>
        Effect.flatMap(run(openWorkspace(workspaceId)), (entry) =>
          entry.sharing.read(machineId, withSharingHistory(entry, workspaceId, remote, readHistory))
        ).pipe(boundary),
      /**
       * Cached machine-sharing read for native session access and workspace search:
       * resolves same-member owned machines from the verified local ledger with
       * zero network calls (working offline too), and uses the 15-minute RAM cache
       * (`readSessionAccess`, `force = false`) for machines owned by other members.
       */
      readMachineSessionAccess: (
        workspaceId: string,
        machineId: string,
        remote: SharingRemote,
        readHistory?: DesktopE2eeManagementRemote['history']
      ) =>
        Effect.flatMap(run(openWorkspace(workspaceId)), (entry) =>
          Effect.flatMap(entry.ownedMachineSessionView(machineId), (owned) =>
            owned
              ? Effect.succeed(owned)
              : entry.sharing
                  .readSessionAccess(
                    machineId,
                    withSharingHistory(entry, workspaceId, remote, readHistory)
                  )
                  .pipe(Effect.map((result) => result.view))
          )
        ).pipe(boundary),
      updateMachineSharing: (
        workspaceId: string,
        machineId: string,
        generation: string,
        requestId: string,
        change: import('@lody/platform').E2eeMachineSharingChange,
        remote: SharingRemote,
        readHistory?: DesktopE2eeManagementRemote['history']
      ) =>
        Effect.flatMap(run(openWorkspace(workspaceId)), (entry) =>
          entry.sharing.write(
            machineId,
            generation,
            requestId,
            change,
            withSharingHistory(entry, workspaceId, remote, readHistory)
          )
        ).pipe(boundary),
      /** Sign one schedule declaration. The host computes the definition fingerprint
       * from the document itself; the renderer never supplies a digest or signer. */
      signScheduleDeclaration: (
        workspaceId: string,
        document: Pick<ScheduleDocument, 'definition' | 'prompt' | 'message'>,
        manualRunKey?: string
      ) =>
        Effect.flatMap(run(openWorkspace(workspaceId)), (entry) =>
          Effect.gen(function* () {
            const subject = yield* Effect.try({
              try: () => scheduleDeclarationSubject(document, manualRunKey),
              catch: () => fail('invalid-input')
            })
            const signed = yield* entry.signIntent({
              ...subject,
              workspaceId,
              contentDigest: Uint8Array.from(Buffer.from(subject.contentDigest, 'hex'))
            })
            return encodeE2eeIntentRecord({
              kind: subject.kind,
              ...signed
            })
          })
        ).pipe(boundary),
      /** Sign one permission prompt response. The host computes the canonical prompt+outcome
       * digest and rejects guest/recovery devices; the renderer never supplies a digest. */
      signPermissionResponse: (
        workspaceId: string,
        input: Parameters<typeof permissionResponseSubject>[0]
      ) =>
        Effect.flatMap(run(openWorkspace(workspaceId)), (entry) =>
          Effect.gen(function* () {
            const subject = yield* Effect.try({
              try: () => permissionResponseSubject(input),
              catch: () => fail('invalid-input')
            })
            const signed = yield* entry.signIntent({
              ...subject,
              workspaceId,
              contentDigest: Uint8Array.from(Buffer.from(subject.contentDigest, 'hex'))
            })
            return encodeE2eeIntentRecord({
              kind: subject.kind,
              ...signed
            })
          })
        ).pipe(boundary),
      prepareDispatch: (
        workspaceId: string,
        targetMachineId: string,
        input: E2eeDispatchInput,
        remote?: SharingRemote,
        readHistory?: DesktopE2eeManagementRemote['history']
      ) =>
        Effect.flatMap(run(openWorkspace(workspaceId)), (entry) =>
          entry.rpc.prepareDispatch(
            targetMachineId,
            input,
            remote
              ? (machineId) =>
                  Effect.gen(function* () {
                    const status = yield* entry.status()
                    // A retained verified withdrawal answers locally; only a newer
                    // verified read (machine-sharing views) can release it.
                    if (
                      yield* entry.sharing.knownDenial(
                        machineId,
                        status.signingPublicKey ?? '',
                        undefined
                      )
                    )
                      return false
                    const decision = yield* entry.sharing.authorize(
                      machineId,
                      status.signingPublicKey ?? '',
                      undefined,
                      withSharingHistory(entry, workspaceId, remote, readHistory)
                    )
                    // An unverifiable policy is not a known withdrawal.
                    if (!decision.allowed && decision.reason === 'policy-unavailable')
                      return yield* Effect.fail(new Error('e2ee_machine_sharing_unavailable'))
                    return decision.allowed
                  })
              : undefined
          )
        ).pipe(boundary),
      /**
       * Best-effort, once per opened entry: authorize this device against the sharing
       * policy of other members' machines so an interactive dispatch finds a fresh grant.
       * Only an already open entry is used; failures are ignored and decide nothing.
       */
      prewarmMachineSharing: (
        workspaceId: string,
        remote: SharingRemote,
        readHistory?: DesktopE2eeManagementRemote['history']
      ) =>
        Effect.flatMap(
          run(Effect.sync(() => entries.get(workspaceId))),
          (entry): Effect.Effect<void> => {
            if (!entry || entry.isClosing() || prewarmedSharing.has(entry)) return Effect.void
            prewarmedSharing.add(entry)
            return Effect.gen(function* () {
              const machines = (yield* entry.sharedMachineTargets()).slice(0, SHARING_PREWARM_LIMIT)
              if (!machines.length) return
              const requester = (yield* entry.status()).signingPublicKey ?? ''
              const shared = withSharingHistory(entry, workspaceId, remote, readHistory)
              yield* Effect.forEach(
                machines,
                (machineId) =>
                  Effect.ignore(entry.sharing.authorize(machineId, requester, undefined, shared)),
                { concurrency: 2, discard: true }
              )
            }).pipe(Effect.ignore)
          }
        ).pipe(Effect.ignore),
      prepareFeatureRpc: (
        workspaceId: string,
        input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput
      ) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.rpc.prepareFeature(input))),
      signForkClaimResolution: (
        workspaceId: string,
        input: {
          readonly targetMachineDeviceIdHex: string
          readonly conflictSignerDeviceIdHex: string
          readonly conflictPosition: number
          readonly localHeadHex: string
          readonly claimedHeadHex: string
          readonly requestIdHex?: string
        }
      ) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.signForkClaimResolution(input)
          )
        ),
      acceptFeatureRpcResponse: (
        workspaceId: string,
        input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput,
        frame: string
      ) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.rpc.acceptFeatureResponse(input, frame)
          )
        ),
      acceptDispatchResponse: (
        workspaceId: string,
        targetMachineId: string,
        input: E2eeDispatchInput,
        frameHex: string
      ) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.rpc.acceptResponse(targetMachineId, input, frameHex)
          )
        ),
      /**
       * Resolves the machine's iroh route under the host lock without any network
       * wait. Callers run the route's `ready`/`call` after releasing every lock.
       */
      irohPeek: (workspaceId: string, targetMachineId: string) =>
        run(
          Effect.gen(function* () {
            const entry = entries.get(workspaceId)
            return entry?.iroh ? yield* entry.iroh.peek(targetMachineId) : undefined
          })
        ),
      irohPrepare: (workspaceId: string, targetMachineId: string) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.iroh
              ? entry.iroh.prepare(targetMachineId)
              : Effect.fail(new Error('iroh_unavailable'))
          )
        ),
      ledgerView: (workspaceId: string) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.ledgerView())),
      /** Prepare the original authenticated current envelope without mailbox I/O. */
      prepareKeyDelivery: (
        workspaceId: string,
        recipient: string,
        mailbox: (signal: AbortSignal) => KeyMailbox['Service']
      ) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.prepareKeyDelivery(recipient, mailbox)
          )
        ),
      /** Whether this device's verified ledger makes `device` a key distribution target. */
      keyDeliveryTarget: (workspaceId: string, device: string) =>
        run(Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.keyDeliveryTarget(device))),
      /** The admission still in force for the row's device, to deliver again instead of signing. */
      accountAdmissionOriginal: (workspaceId: string, row: { possessionEvidence: Uint8Array }) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.accountAdmissionOriginal(row))
        ),
      /** Whether `record` is a personal admission on this device's verified chain whose
       * device is still a current personal device of its signer's active membership. */
      accountAdmissionInstallable: (workspaceId: string, record: Uint8Array) =>
        run(
          Effect.flatMap(openWorkspace(workspaceId), (entry) =>
            entry.accountAdmissionInstallable(record)
          )
        ),
      /** Positive evidence only: 'delivered' when the mailbox holds an envelope for `device`
       * at the current epoch (the check KeyDistributor uses for `Observed`), else a code.
       * The status read runs after releasing the host lock. */
      keyDeliveryEvidence: (
        workspaceId: string,
        device: string,
        mailbox: (signal: AbortSignal) => KeyMailbox['Service']
      ) =>
        Effect.flatMap(
          run(
            Effect.flatMap(openWorkspace(workspaceId), (entry) => entry.keyDeliveryEvidence(device))
          ),
          (local) =>
            typeof local === 'string'
              ? Effect.succeed(local)
              : mailbox(local.signal)
                  .status({ genesis: local.genesis, epoch: local.epoch, recipient: device })
                  .pipe(
                    Effect.map((remote) =>
                      remote.genesis === local.genesis &&
                      remote.epoch === local.epoch &&
                      remote.recipient === device &&
                      (remote.status === 'EnvelopeStored' ||
                        remote.status === 'InstallationReported')
                        ? 'delivered'
                        : remote.status === 'NeedsEnvelope'
                          ? 'e2ee_key_not_sent'
                          : remote.status === 'Obsolete'
                            ? 'e2ee_key_epoch_changed'
                            : 'e2ee_key_recipient_ineligible'
                    ),
                    Effect.catch(() => Effect.succeed('e2ee_key_status_unavailable'))
                  )
        ),
      /** Default-off: install the keys a restore read through R into this device. */
      installRecoveredKeys: (
        workspaceId: string,
        recovered: readonly (readonly [number, Bytes.EpochKey])[]
      ) =>
        run(openWorkspace(workspaceId)).pipe(
          Effect.flatMap((entry) => entry.installRecoveredKeys(recovered))
        ),
      hasVerifiedTip: (
        workspaceId: string,
        tip: { readonly head: Bytes.RecordHash; readonly length: number }
      ) =>
        run(openWorkspace(workspaceId)).pipe(Effect.flatMap((entry) => entry.hasVerifiedTip(tip))),
      /** Default-off: a recovery owner for one workspace, in the caller's Scope. */
      workspaceRecovery: (workspaceId: string, ports: DesktopWorkspaceRecoveryPorts) =>
        run(openWorkspace(workspaceId)).pipe(Effect.flatMap((entry) => entry.recoveryOwner(ports))),
      workspaceRecoveryAbandon: (
        workspaceId: string,
        ports: Pick<DesktopWorkspaceRecoveryPorts, 'local' | 'submitOriginal'> & {
          readonly vaultId: string
        }
      ) =>
        run(openWorkspace(workspaceId)).pipe(
          Effect.flatMap((entry) => entry.abandonRecovery(ports))
        ),
      refreshWorkspaceLedger: (
        workspaceId: string,
        history: DesktopE2eeManagementRemote['history']
      ) =>
        run(openWorkspace(workspaceId)).pipe(
          Effect.flatMap((entry) => entry.refreshSharingLedger(history))
        ),
      ingestLedgerRecords: (workspaceId: string, page: E2eeWorkspaceHistoryPage) =>
        run(
          Effect.suspend(() => {
            const entry = entries.get(workspaceId)
            return entry && !entry.isClosing() ? entry.ingest(page) : Effect.fail(fail('closed'))
          })
        ).pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (result.upgradeRequiredAt !== undefined) options.onUpgradeHalt?.(workspaceId)
              else options.onVerifiedChange?.(workspaceId)
            })
          ),
          Effect.onError((cause) =>
            cause.reasons.every(
              (reason) =>
                reason._tag === 'Fail' &&
                reason.error instanceof DesktopE2eeRuntimeError &&
                reason.error.code === 'invalid-input'
            )
              ? Effect.void
              : closeWorkspace(workspaceId).pipe(Effect.orDie)
          )
        ),
      installAccountReplacement: (
        ...args: Parameters<typeof options.bootstrap.installAccountReplacement>
      ) =>
        run(
          Effect.suspend(() =>
            entries.has(args[0].workspaceId)
              ? Effect.fail(fail('conflict'))
              : options.bootstrap.installAccountReplacement(...args)
          )
        ),
      beginCloseWorkspace,
      pendingClose,
      closeWorkspace,
      resetIroh: () =>
        Effect.forEach(
          [...entries.values()].filter((entry) => !entry.isClosing() && entry.iroh),
          (entry) => entry.iroh!.reset(),
          { discard: true }
        ),
      close
    }
  }
)
