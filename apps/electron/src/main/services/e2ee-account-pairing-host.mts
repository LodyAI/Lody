import type { DatabaseSync } from 'node:sqlite'
import { Effect, Exit, Result } from 'effect'
import type {
  E2eeAccountPairingReplies,
  E2eeAccountPairingRequests,
  E2eeAppendRecordRequest,
  E2eeDeviceAccess,
  E2eeWorkspaceHistoryPage,
  E2eeAppendRecordReply,
  E2eeWorkspaceBatchReply,
  E2eeAccountPairingMailboxPreview,
  E2eeWorkspaceHistoryRequest
} from '@lody/cloud-api'
import { decodeRecord } from '@lody/e2ee-core/protocol'
import {
  makePortableAccountPairingRequester,
  makeAccountPairingBatch,
  accountPairingMailboxPreview,
  type AccountPairingIdentityHost
} from '@lody/e2ee-client/account-requester'
import type { LedgerJoin } from '@lody/e2ee-core'
import type { Bytes } from '@lody/e2ee-core/protocol'
import {
  LedgerLogError,
  type EpochStagingStore,
  type KeyMailbox,
  type LedgerJoinSource
} from '@lody/e2ee-core/services'
import { rememberDesktopE2eeFailure } from './e2ee-diagnostics.mjs'
import {
  makeDesktopAccountPairing,
  type AccountPairingApproverFilter,
  type AccountPairingApproverWorkspace,
  type AccountPairingRequesterFilter
} from './e2ee-account-pairing.mjs'
import { verifyMemberHistory } from './e2ee-member-join.mjs'

/**
 * Connects the account-wide pairing workflow to the desktop's per-workspace hosts.
 * Every port step takes its own account-owner turn and runs network work outside
 * it. Authority still comes only from the workflow's tag checks, the verified
 * ledger and the existing per-workspace join verification.
 */

const hex = (value: Uint8Array): string => Buffer.from(value).toString('hex')
const raw = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'hex'))
const fail = (code: string) => Object.assign(new Error(`e2ee_${code}`), { code })

/** The cloud calls this host needs; the desktop cloud client implements them. */
export interface AccountPairingCloud {
  history(request: E2eeWorkspaceHistoryRequest): Effect.Effect<E2eeWorkspaceHistoryPage, unknown>
  appendRecord(request: E2eeAppendRecordRequest): Effect.Effect<unknown, unknown>
  historyBatch?(
    items: E2eeWorkspaceHistoryRequest[]
  ): Effect.Effect<E2eeWorkspaceBatchReply<E2eeWorkspaceHistoryPage>, unknown>
  appendRecordsBatch?(
    items: E2eeAppendRecordRequest[]
  ): Effect.Effect<E2eeWorkspaceBatchReply<E2eeAppendRecordReply>, unknown>
  joinSource?(
    workspaceId: string,
    genesis: Bytes.GenesisHash,
    access?: { readonly credential?: string; readonly cliToken?: string }
  ): LedgerJoinSource['Service']
  /** Key-round services for one device, bound to the current signed-in client. */
  keyServices(access: E2eeDeviceAccess): Effect.Effect<KeyRoundServices, unknown>
  pairingSubmit(
    request: E2eeAccountPairingRequests['submit']
  ): Effect.Effect<E2eeAccountPairingReplies['submit'], unknown>
  pairingRead(
    request: E2eeAccountPairingRequests['read']
  ): Effect.Effect<E2eeAccountPairingReplies['read'], unknown>
  pairingDecline(request: E2eeAccountPairingRequests['decline']): Effect.Effect<unknown, unknown>
  pairingPublish(request: E2eeAccountPairingRequests['publish']): Effect.Effect<unknown, unknown>
  pairingClaim(
    request: E2eeAccountPairingRequests['claim']
  ): Effect.Effect<E2eeAccountPairingReplies['claim'], unknown>
}

export interface KeyRoundServices {
  mailbox: (signal: AbortSignal) => KeyMailbox['Service']
  staging: (signal: AbortSignal) => EpochStagingStore['Service']
  history: (
    signal: AbortSignal
  ) => (request: E2eeWorkspaceHistoryRequest) => Effect.Effect<E2eeWorkspaceHistoryPage, unknown>
}
/** The parts of an account owner this host uses. */
export interface AccountPairingOwner {
  readonly accountId: string
  /** Window readers per workspace; an entry nobody reads is closed after use. */
  readonly readers: ReadonlyMap<string, ReadonlyMap<number, number>>
  readonly host: {
    status(workspaceId: string): Effect.Effect<
      {
        genesisHash?: string | null
        deviceKind?: string | null
        signingPublicKey?: string | null
        deviceId?: string | null
        position?: string | null
        length?: number
        headHash?: string
        hasCurrentKey?: boolean
      },
      unknown
    >
    prepareKeyDelivery?(
      workspaceId: string,
      recipient: string,
      mailbox: KeyRoundServices['mailbox']
    ): Effect.Effect<{ id: string; frameHex: string } | null, unknown>
    /** The position-1 declaration or due checkpoint to append before a signed admission, or null. */
    prepareWriterPrefix(workspaceId: string): Effect.Effect<E2eeAppendRecordRequest | null, unknown>
    signAccountAdmission(
      workspaceId: string,
      row: { possessionEvidence: Uint8Array }
    ): Effect.Effect<{ requestId: string; record: Uint8Array; evidence: Uint8Array }, unknown>
    ingestLedgerRecords(
      workspaceId: string,
      page: E2eeWorkspaceHistoryPage
    ): Effect.Effect<unknown, unknown>
    ledgerView(workspaceId: string): Effect.Effect<{ recordsHex: readonly string[] }, unknown>
    /** The admission still in force for the row's device, delivered again instead of signed. */
    accountAdmissionOriginal(
      workspaceId: string,
      row: { possessionEvidence: Uint8Array }
    ): Effect.Effect<Uint8Array | null, unknown>
    /** Whether a personal admission is on the verified chain and its device is still a
     * current personal device of the signer's membership. */
    accountAdmissionInstallable(
      workspaceId: string,
      record: Uint8Array
    ): Effect.Effect<boolean, unknown>
    open(workspaceId: string): Effect.Effect<unknown, unknown>
    beginCloseWorkspace?(workspaceId: string): Effect.Effect<Effect.Effect<void, unknown>, unknown>
    closeWorkspace(workspaceId: string): Effect.Effect<unknown, unknown>
    keyRound(
      workspaceId: string,
      mailbox: KeyRoundServices['mailbox'],
      staging: KeyRoundServices['staging'] | undefined,
      history: KeyRoundServices['history'],
      mode?: 'full' | 'receive' | 'distribute' | 'receive-preview'
    ): Effect.Effect<unknown, unknown>
  }
  readonly bootstrap: {
    deviceCredential(workspaceId: string, genesisHash?: string): Effect.Effect<string, unknown>
    accountPairingIdentity(pin: {
      genesisHash: string
      genesisRecordHex: string
      membershipId: string
    }): Effect.Effect<{ possessionEvidence: Uint8Array; credentialHash: Uint8Array }, unknown>
    preparePersonalJoin(pin: {
      version: 1
      workspaceId: string
      genesisHash: string
      genesisRecordHex: string
      endorser: string
      membershipId: string
      pairingSessionId: string
    }): Effect.Effect<unknown, unknown>
    acceptPersonalJoin(workspaceId: string, invitationHex: string): Effect.Effect<unknown, unknown>
    acceptPersonalHistory(
      workspaceId: string,
      pages: readonly E2eeWorkspaceHistoryPage[]
    ): Effect.Effect<unknown, unknown>
    acceptPersonalCheckpoint(
      workspaceId: string,
      joined: LedgerJoin
    ): Effect.Effect<unknown, unknown>
    pendingPersonalJoin(
      workspaceId: string
    ): Effect.Effect<{ offer: { pairingSessionId: string } } | null, unknown>
  }
}

export interface AccountPairingWorkspaceHint {
  workspaceId: string
  name: string
  genesisHash: string
  membershipId?: string
}

/** Inputs of the desktop account-pairing host. */
export interface DesktopAccountPairingHostInput {
  accountId: string
  deviceName: string
  db: DatabaseSync
  cloud: AccountPairingCloud
  /** One account-owner turn for one workspace; `create` allows a new identity directory. */
  withOwner: <A>(
    workspaceId: string,
    work: (owner: AccountPairingOwner) => Effect.Effect<A, unknown>,
    create: boolean
  ) => Promise<A>
  /** Runs an effect returned from an owner turn, outside that turn. */
  run: <A>(effect: Effect.Effect<A, unknown>) => Promise<A>
  /** Display and routing hints for the account's encrypted workspaces. Every
   * workspace's genesis is still verified against its own ledger or request tag. */
  workspaces: () => readonly AccountPairingWorkspaceHint[]
  localWorkspaceIds?: () => readonly string[]
  /** Starts the main-owned member key delivery (distribute-only key round, per-device
   * mailbox evidence, retry and status) for one device the verified ledger admitted.
   * Must return at once. It may return a handle that settles when the first delivery
   * attempt ends; the approval waits on it, bounded, before publishing, and its failure
   * or rejection is ignored. */
  deliverKeys?: (
    workspaceId: string,
    requestId: string,
    device: string
  ) => Effect.Effect<void, never> | Promise<void> | void
  prepareInlineDelivery?: (
    workspaceId: string,
    requestId: string,
    device: string
  ) => { active(): boolean; delivered(): void }
  now?: () => number
}

/** The infallible first-attempt handle the shared workflow waits on, if any. A promise
 * is observed at once, so a rejection no approval waits for is never unhandled. */
const firstPassOf = (
  handle: Effect.Effect<void, never> | Promise<void> | void
): Effect.Effect<void, never> | undefined => {
  if (Effect.isEffect(handle)) return Effect.ignoreCause(handle)
  if (handle instanceof Promise) {
    const settled = handle.then(
      () => undefined,
      () => undefined
    )
    return Effect.promise(() => settled)
  }
  return undefined
}

/** Workspace inspections that run at once while listing approver or requester ports. */
const LISTING_CONCURRENCY = 4

/**
 * The approver and requester ports of the shared workflow over this account's
 * per-workspace owners. The requester side is the shared portable requester; this
 * module supplies the desktop identity, join journal and activation.
 */
export function makeDesktopAccountPairingWorkspaces(
  input: Omit<DesktopAccountPairingHostInput, 'deviceName' | 'db' | 'now'>
) {
  const { cloud } = input
  function promise<A>(work: () => Promise<A>): Effect.Effect<A, unknown> {
    return Effect.tryPromise({ try: work, catch: (error) => error })
  }
  function owner<A>(
    workspaceId: string,
    work: (current: AccountPairingOwner) => Effect.Effect<A, unknown>,
    create = false
  ): Effect.Effect<A, unknown> {
    return promise(() =>
      input.withOwner(
        workspaceId,
        (current) =>
          current.accountId === input.accountId
            ? work(current)
            : Effect.fail(fail('account_mismatch')),
        create
      )
    )
  }
  /** Closes the runtime entry this workflow opened, unless a window is reading it.
   * Detaches under the account lock and drains outside it so close cannot re-enter. */
  const release = (workspaceId: string) =>
    owner(workspaceId, (current) =>
      current.readers.get(workspaceId)?.size
        ? Effect.succeed<Effect.Effect<void, unknown> | null>(null)
        : current.host.beginCloseWorkspace
          ? current.host.beginCloseWorkspace(workspaceId)
          : Effect.succeed(current.host.closeWorkspace(workspaceId))
    ).pipe(
      Effect.flatMap((drain) => (drain ? promise(() => input.run(drain)) : Effect.void)),
      Effect.ignore
    )
  function transient<A>(workspaceId: string, work: Effect.Effect<A, unknown>) {
    return Effect.ensuring(work, release(workspaceId))
  }
  const rawStatusOf = (workspaceId: string) =>
    transient(
      workspaceId,
      owner(workspaceId, (current) => current.host.status(workspaceId))
    ).pipe(
      Effect.catch((error) => {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? (error as { code: unknown }).code
            : null
        const isMissingBinding =
          code === 'missing-binding' ||
          (error instanceof Error && error.message === 'e2ee_missing-binding')
        return isMissingBinding ? Effect.succeed(null) : Effect.fail(error)
      })
    )
  const statusOf = (workspaceId: string) =>
    rawStatusOf(workspaceId).pipe(Effect.orElseSucceed(() => null))

  /** Pulls the verified ledger forward after an append, outside any owner turn. */
  const refresh = Effect.fnUntraced(function* (workspaceId: string) {
    const status = yield* owner(workspaceId, (current) => current.host.status(workspaceId))
    let cursor: string | undefined
    let checkpoint: E2eeWorkspaceHistoryPage['checkpoint'] | undefined
    const after = status.position ?? undefined
    do {
      const page = yield* cloud.history({
        workspaceId,
        ...(cursor ? { cursor, checkpoint } : after ? { after } : {})
      })
      checkpoint ??= page.checkpoint
      const ingest = yield* owner(workspaceId, (current) =>
        Effect.succeed(current.host.ingestLedgerRecords(workspaceId, page))
      )
      yield* promise(() => input.run(ingest))
      cursor = page.nextCursor ?? undefined
    } while (cursor)
  })

  /** Where an original stands in the verified ledger: in it with its device still a current
   * personal device of the signer's membership, displaced by another record at the same
   * position or left behind by a later revocation, or not yet decided. An approval names
   * only a `committed` record, so the new device can always install it. */
  const disposition = Effect.fnUntraced(function* (workspaceId: string, record: Uint8Array) {
    const ledger = yield* owner(workspaceId, (current) => current.host.ledgerView(workspaceId))
    const original = decodeRecord(record)
    if (Result.isFailure(original) || original.success.body.type !== 'ordinary')
      return yield* Effect.fail(fail('corrupt'))
    const previous = hex(original.success.body.previousHash.toBytes())
    let displaced = false
    for (const recordHex of ledger.recordsHex) {
      if (recordHex === hex(record))
        return (yield* owner(workspaceId, (current) =>
          current.host.accountAdmissionInstallable(workspaceId, record)
        ))
          ? ('committed' as const)
          : ('lost' as const)
      const other = decodeRecord(raw(recordHex))
      if (
        Result.isSuccess(other) &&
        other.success.body.type === 'ordinary' &&
        hex(other.success.body.previousHash.toBytes()) === previous
      )
        displaced = true
    }
    return displaced ? ('lost' as const) : ('unknown' as const)
  })

  /** Opens the newly installed workspace, pulls its ledger forward and receives this
   * device's own current key with its own credential, all outside any owner turn. The
   * remaining report, distribution and repair work stays with the next full round. */
  const activate = (workspaceId: string, preview?: E2eeAccountPairingMailboxPreview) =>
    transient(
      workspaceId,
      Effect.gen(function* () {
        yield* owner(workspaceId, (current) => current.host.open(workspaceId))
        const credential = yield* owner(workspaceId, (current) =>
          current.bootstrap.deviceCredential(workspaceId)
        )
        const services = yield* cloud.keyServices({ workspaceId, credential })
        const mailboxes = new WeakMap<AbortSignal, KeyMailbox['Service']>()
        const mailbox = (signal: AbortSignal) => {
          let instance = mailboxes.get(signal)
          if (!instance) {
            const live = services.mailbox(signal)
            instance = preview ? accountPairingMailboxPreview(live, preview) : live
            mailboxes.set(signal, instance)
          }
          return instance
        }
        const round = yield* owner(workspaceId, (current) =>
          Effect.succeed(
            current.host.keyRound(
              workspaceId,
              mailbox,
              preview?.items.length ? undefined : services.staging,
              services.history,
              preview?.items.length ? 'receive-preview' : 'receive'
            )
          )
        )
        yield* promise(() => input.run(round))
        const installed = yield* owner(workspaceId, (current) => current.host.status(workspaceId))
        if (installed.hasCurrentKey === false) {
          yield* refresh(workspaceId)
          yield* promise(() => input.run(round))
        }
      })
    )

  const ingestHistory = Effect.fnUntraced(function* (
    workspaceId: string,
    page: E2eeWorkspaceHistoryPage
  ) {
    const ingest = yield* owner(workspaceId, (current) =>
      Effect.succeed(current.host.ingestLedgerRecords(workspaceId, page))
    )
    yield* promise(() => input.run(ingest))
    if (page.nextCursor !== null) yield* refresh(workspaceId)
  })
  const settleAppend = Effect.fnUntraced(function* (workspaceId: string, record: Uint8Array) {
    const settled = yield* disposition(workspaceId, record)
    if (settled !== 'committed')
      return yield* Effect.fail(fail(settled === 'lost' ? 'admission-lost' : 'append_unconfirmed'))
  })
  const batch =
    cloud.historyBatch && cloud.appendRecordsBatch
      ? makeAccountPairingBatch({ history: cloud.historyBatch, append: cloud.appendRecordsBatch })
      : undefined
  type Status = Effect.Success<ReturnType<AccountPairingOwner['host']['status']>>
  const approves = (hint: AccountPairingWorkspaceHint, status: Status | null) =>
    status?.deviceKind === 'personal' &&
    status.genesisHash === hint.genesisHash &&
    !!status.signingPublicKey &&
    !!status.deviceId
  const approverWorkspace = (
    hint: AccountPairingWorkspaceHint,
    status: Status
  ): AccountPairingApproverWorkspace => {
    const workspaceId = hint.workspaceId
    let inlineDelivery: { active(): boolean; delivered(): void } | undefined
    return {
      workspaceId,
      name: hint.name,
      genesis: raw(hint.genesisHash),
      deviceId: raw(status.deviceId!),
      ...(status.headHash && status.length !== undefined
        ? {
            checkpoint: {
              headHash: status.headHash,
              length: status.length,
              ...(status.position ? { position: status.position } : {})
            }
          }
        : {}),
      ...(batch ? { batch } : {}),
      ingestHistory: (page) => ingestHistory(workspaceId, page),
      settleAppend: (record) => settleAppend(workspaceId, record),
      prepareDelivery: (recipient, requestId) =>
        Effect.gen(function* () {
          const credential = yield* owner(workspaceId, (current) =>
            current.bootstrap.deviceCredential(workspaceId)
          )
          const services = yield* cloud.keyServices({ workspaceId, credential })
          return yield* owner(workspaceId, (current) =>
            (
              current.host.prepareKeyDelivery?.(workspaceId, hex(recipient), services.mailbox) ??
              Effect.succeed(null)
            ).pipe(
              Effect.tap((prepared) =>
                Effect.sync(() => {
                  if (prepared)
                    inlineDelivery = input.prepareInlineDelivery?.(
                      workspaceId,
                      requestId,
                      hex(recipient)
                    )
                })
              )
            )
          )
        }),
      delivered: () => Effect.sync(() => inlineDelivery?.delivered()),
      // The workflow's `releasing` bracket closes every listed workspace once at
      // the end of inspection or approval, avoiding repeated SQLite reopen churn.
      refresh: () => refresh(workspaceId),
      sign: (row) =>
        Effect.gen(function* () {
          for (let step = 0; step < 2; step++) {
            const prefix = yield* owner(workspaceId, (current) =>
              current.host.prepareWriterPrefix(workspaceId)
            )
            if (!prefix) break
            yield* Effect.exit(cloud.appendRecord(prefix))
            yield* refresh(workspaceId)
          }
          return yield* owner(workspaceId, (current) =>
            current.host.signAccountAdmission(workspaceId, row)
          )
        }),
      original: (row) =>
        owner(workspaceId, (current) => current.host.accountAdmissionOriginal(workspaceId, row)),
      append: (requestId, record, credentialHash, evidence) =>
        Effect.gen(function* () {
          const appended = yield* Effect.result(
            cloud.appendRecord({
              workspaceId,
              requestId,
              recordHex: hex(record),
              evidenceHex: hex(evidence),
              credentialHash: hex(credentialHash)
            })
          )
          // Verified reads beat lost acknowledgements: settle from the ledger.
          const page = Result.isSuccess(appended)
            ? (appended.success as E2eeAppendRecordReply | null)?.historyPage
            : undefined
          if (page) yield* ingestHistory(workspaceId, page)
          else yield* refresh(workspaceId)
          const settled = yield* disposition(workspaceId, record)
          if (settled === 'committed') return undefined
          if (settled === 'lost') return yield* Effect.fail(fail('admission-lost'))
          if (Result.isFailure(appended)) return yield* Effect.fail(appended.failure)
          return yield* Effect.fail(fail('append_unconfirmed'))
        }),
      access: () =>
        owner(workspaceId, (current) =>
          Effect.map(current.bootstrap.deviceCredential(workspaceId), (credential) => ({
            workspaceId,
            credential
          }))
        ),
      release: () => release(workspaceId),
      ...(input.deliverKeys
        ? {
            deliverKeys: (device: Uint8Array, requestId: string) =>
              Effect.sync(() =>
                inlineDelivery && !inlineDelivery.active()
                  ? undefined
                  : firstPassOf(input.deliverKeys!(workspaceId, requestId, hex(device)))
              )
          }
        : {})
    }
  }

  const approverWorkspaces = (filter?: AccountPairingApproverFilter) => {
    const listed = input
      .workspaces()
      .filter(
        (hint) =>
          (!filter?.workspaceIds || filter.workspaceIds.has(hint.workspaceId)) &&
          (!filter?.geneses || filter.geneses.has(hint.genesisHash))
      )
    // Every inspection that leaves its workspace open is recorded the moment it exits;
    // any other exit, including interruption, closes it again. A failed or interrupted
    // listing therefore releases every workspace opened by any concurrent inspection.
    const opened: string[] = []
    return Effect.forEach(
      listed,
      (hint) =>
        owner(hint.workspaceId, (current) => current.host.status(hint.workspaceId)).pipe(
          Effect.orElseSucceed(() => null),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && approves(hint, exit.value)
              ? Effect.sync(() => void opened.push(hint.workspaceId))
              : release(hint.workspaceId)
          )
        ),
      { concurrency: LISTING_CONCURRENCY }
    ).pipe(
      Effect.map((statuses) =>
        listed.flatMap((hint, index) => {
          const status = statuses[index] ?? null
          return approves(hint, status) ? [approverWorkspace(hint, status!)] : []
        })
      ),
      Effect.onError(() =>
        Effect.forEach(opened, (workspaceId) => release(workspaceId), { discard: true })
      )
    )
  }

  /** The desktop identity and join journal of one workspace, as the shared requester
   * uses them. The pin of a later install keeps the membership and genesis record that
   * this listing's identity step proved possession for. */
  const identityHost = (hint: AccountPairingWorkspaceHint): AccountPairingIdentityHost => {
    const workspaceId = hint.workspaceId
    let proven: { membershipId: string; genesisRecordHex: string } | undefined
    const install = (
      pin: {
        endorser: string
        membershipId: string
        genesisRecordHex: string
        pairingSessionId: string
      },
      accept: (current: AccountPairingOwner) => Effect.Effect<unknown, unknown>
    ) =>
      Effect.gen(function* () {
        yield* owner(
          workspaceId,
          (current) =>
            current.bootstrap.preparePersonalJoin({
              version: 1,
              workspaceId,
              genesisHash: hint.genesisHash,
              genesisRecordHex: proven?.genesisRecordHex ?? pin.genesisRecordHex,
              // The signer of the tag-authenticated admission record in the verified ledger.
              endorser: pin.endorser,
              membershipId: proven?.membershipId ?? pin.membershipId,
              // A stable, request-independent session for the existing join journal.
              pairingSessionId: pin.pairingSessionId
            }),
          true
        )
        yield* owner(workspaceId, accept)
      })
    return {
      workspaceId,
      genesisHash: hint.genesisHash,
      prepareAccountIdentity: (pin) => {
        proven = { membershipId: pin.membershipId, genesisRecordHex: pin.genesisRecordHex }
        return owner(
          workspaceId,
          (current) =>
            current.bootstrap.accountPairingIdentity({
              genesisHash: hint.genesisHash,
              genesisRecordHex: pin.genesisRecordHex,
              membershipId: pin.membershipId
            }),
          true
        )
      },
      // An unrelated unfinished per-workspace exchange keeps its own journal row: the
      // shared requester reports this workspace as blocked instead of overwriting it.
      pendingPersonalJoin: () =>
        Effect.map(
          owner(workspaceId, (current) => current.bootstrap.pendingPersonalJoin(workspaceId)),
          (pending) => (pending ? { pairingSessionId: pending.offer.pairingSessionId } : null)
        ),
      // Every v2 approval installs from verified history (formats-v1 §17.2).
      acceptAccountHistory: (accepted) =>
        accepted.endorser
          ? Effect.asVoid(
              install({ ...accepted, endorser: accepted.endorser }, (current) =>
                current.bootstrap.acceptPersonalHistory(workspaceId, accepted.pages)
              )
            )
          : Effect.fail(fail('invalid-ledger')),
      acceptAccountCheckpoint: (accepted) =>
        accepted.endorser
          ? Effect.asVoid(
              install({ ...accepted, endorser: accepted.endorser }, (current) =>
                current.bootstrap.acceptPersonalCheckpoint(workspaceId, accepted.joined)
              )
            )
          : Effect.fail(fail('invalid-ledger')),
      // Like the per-workspace claim: open, refresh and install current keys now. Best
      // effort: the shared requester only records a failure, and opening repeats this.
      activate: (preview) => Effect.asVoid(activate(workspaceId, preview)),
      isLocallyJoined: () =>
        Effect.map(rawStatusOf(workspaceId), (status) =>
          Boolean(
            status?.deviceKind === 'personal' &&
            status.hasCurrentKey &&
            status.genesisHash?.toLowerCase() === hint.genesisHash.toLowerCase()
          )
        )
    }
  }

  const localCredential = (workspaceId: string, genesisHash?: string) =>
    transient(
      workspaceId,
      owner(workspaceId, (current) => current.bootstrap.deviceCredential(workspaceId, genesisHash))
    ).pipe(
      Effect.catch((error) => {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? (error as { code: unknown }).code
            : null
        const isMissingBinding =
          code === 'missing-binding' ||
          (error instanceof Error && error.message === 'e2ee_missing-binding')
        return isMissingBinding ? Effect.succeed(undefined) : Effect.fail(error)
      })
    )

  let activeFilter: AccountPairingRequesterFilter | undefined
  const portableRequester = makePortableAccountPairingRequester({
    accountId: input.accountId,
    workspaces: input.workspaces,
    history: (request, opts) =>
      Effect.flatMap(
        request.credential
          ? Effect.succeed(request.credential)
          : opts?.useDeviceCredential === false
            ? Effect.succeed(undefined)
            : localCredential(
                request.workspaceId,
                input.workspaces().find((w) => w.workspaceId === request.workspaceId)?.genesisHash
              ),
        (credential) => cloud.history(credential ? { ...request, credential } : request)
      ),
    ...(cloud.historyBatch ? { historyBatch: cloud.historyBatch } : {}),
    ...(cloud.joinSource
      ? {
          joinSource: (workspaceId, genesis, opts) => {
            if (opts?.useDeviceCredential === false) return cloud.joinSource!(workspaceId, genesis)
            const genesisHex = hex(genesis.toBytes())
            const resolveCredential = () =>
              localCredential(workspaceId, genesisHex).pipe(
                Effect.mapError((cause) =>
                  cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
                )
              )
            return {
              readRecords: (fromIndex, limit) =>
                Effect.flatMap(resolveCredential(), (credential) =>
                  cloud.joinSource!(
                    workspaceId,
                    genesis,
                    credential ? { credential } : undefined
                  ).readRecords(fromIndex, limit)
                ),
              readSnapshot: (stateDigest, budget) =>
                Effect.flatMap(resolveCredential(), (credential) =>
                  cloud.joinSource!(
                    workspaceId,
                    genesis,
                    credential ? { credential } : undefined
                  ).readSnapshot(stateDigest, budget)
                )
            } satisfies LedgerJoinSource['Service']
          }
        }
      : {}),
    verifyHistory: verifyMemberHistory,
    diagnostics: rememberDesktopE2eeFailure,
    // Workspaces where this device already holds an active personal identity need no
    // pairing. Each status read opens its store, so it is released right after.
    host: (workspaceId, hint) =>
      Effect.map(statusOf(workspaceId), (status) =>
        !activeFilter?.geneses && status?.deviceKind === 'personal' && status.hasCurrentKey
          ? null
          : identityHost(hint)
      )
  })
  /** Routing hints come only from this account's workspace list, never from the caller. */
  const requesterWorkspaces = (
    hints?: readonly { workspaceId: string; name: string; genesisHash: string }[],
    filter?: AccountPairingRequesterFilter
  ) => {
    activeFilter = filter
    return portableRequester(filter?.includeJoined ? hints : undefined, filter).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          activeFilter = undefined
        })
      )
    )
  }

  const locallyJoinedWorkspaces = (geneses: ReadonlySet<string>) =>
    Effect.gen(function* () {
      const candidateIds = new Set<string>()
      for (const hint of input.workspaces()) candidateIds.add(hint.workspaceId)
      for (const id of input.localWorkspaceIds?.() ?? []) candidateIds.add(id)
      const results = yield* Effect.forEach(
        [...candidateIds],
        (workspaceId) =>
          Effect.result(
            rawStatusOf(workspaceId).pipe(
              Effect.map((status) => {
                const verifiedGenesis = status?.genesisHash?.toLowerCase()
                return status?.deviceKind === 'personal' &&
                  status.hasCurrentKey &&
                  verifiedGenesis &&
                  geneses.has(verifiedGenesis)
                  ? { workspaceId, genesisHex: verifiedGenesis }
                  : null
              })
            )
          ),
        { concurrency: 4 }
      )
      const matched: { workspaceId: string; genesisHex: string }[] = []
      const matchedGeneses = new Set<string>()
      let firstFailure: unknown = undefined
      for (const res of results) {
        if (Result.isFailure(res)) {
          if (firstFailure === undefined) firstFailure = res.failure
        } else if (res.success !== null) {
          matched.push(res.success)
          matchedGeneses.add(res.success.genesisHex)
        }
      }
      if (firstFailure !== undefined && [...geneses].some((g) => !matchedGeneses.has(g))) {
        return yield* Effect.fail(firstFailure)
      }
      return matched
    })

  return { approverWorkspaces, requesterWorkspaces, locallyJoinedWorkspaces }
}

export function makeDesktopAccountPairingHost(input: DesktopAccountPairingHostInput) {
  const { cloud } = input
  return makeDesktopAccountPairing({
    db: input.db,
    account: input.accountId,
    deviceName: input.deviceName,
    relay: {
      submit: (request) => cloud.pairingSubmit(request),
      read: (lookupId) => cloud.pairingRead({ lookupId }),
      decline: (requestId) => cloud.pairingDecline({ requestId }),
      publish: (request) => cloud.pairingPublish(request),
      claim: (lookupId) => cloud.pairingClaim({ lookupId })
    },
    ...makeDesktopAccountPairingWorkspaces(input),
    ...(input.now ? { now: input.now } : {})
  })
}
