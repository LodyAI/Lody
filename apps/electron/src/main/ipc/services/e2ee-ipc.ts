import { formatE2eeDeviceLabel } from '@lody/shared/e2ee-device-notes'
import { recoveryHistoryBatcher } from '../../services/e2ee-recovery-history.mjs'
import { ProductWindowIpcService } from '../product-window-ipc-service'
import {
  id as sharingId,
  generation as sharingGeneration,
  requestId as sharingRequestId,
  sharingChangeSchema
} from '@lody/e2ee-machine-sharing/schemas'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { app, BrowserWindow, dialog } from 'electron'
import {
  E2eeDeviceRevokedError,
  E2eeMemberRemovedError,
  E2eeStreamGcError
} from '../../services/e2ee-cloud-errors.mjs'
import { Effect, Exit, Layer, Result } from 'effect'
import { z } from 'zod'
import { getIpcContext, IpcMethod } from 'electron-ipc-decorator'
import { translateAppText } from '../../app-language'
import type {
  E2eeMemberJoinReceipt,
  E2eeRefreshKeyMode,
  E2eeRefreshOptions,
  E2eeWorkspaceRuntime
} from '@lody/platform'
import { LedgerJoinSource, LedgerLogError, type RecoveryVaultStore } from '@lody/e2ee-core/services'
import { Bytes, deviceIdOf, type JoinAnchor } from '@lody/e2ee-core/protocol'
import { joinWorkspaceFromAnchor } from '@lody/e2ee-client/checkpoint-join'
import {
  computeMemberJoinRequestMac,
  memberAdmissionBlocked,
  memberSafetyNumber
} from '@lody/e2ee-client/member'
import { PersonalHostError } from '@lody/e2ee-client/errors'
import { isLocalPlatform } from '../../platform'
import {
  validateDesktopE2eeCreationIntent,
  type DesktopE2eeCreationIntent
} from '../../services/e2ee-bootstrap.mjs'
import {
  releaseDesktopE2eeReader,
  resetDesktopE2eeIrohOnWake,
  resetDesktopE2eeIdentity,
  recordDesktopE2eeCreated,
  prepareDesktopE2eeCreation,
  desktopE2eeCloudClient,
  runDesktopE2eeOperation,
  inspectDesktopE2eeCachedState,
  withDesktopE2eeAccount,
  peekDesktopE2eeReader,
  cleanupRemovedDesktopWorkspace,
  countDesktopE2eeReaders,
  publicAccessLoss,
  desktopAccountPairingDatabase,
  desktopE2eeHasWorkspaceIdentity,
  desktopE2eeRecoveryJournalPath,
  detachWorkspaceIfEmpty,
  onDesktopE2eeReadersDropped,
  openWithDrain
} from '../../services/e2ee-account-runtime'
import { subscribePowerLifecycle } from '../../power-state-broadcast'
import {
  E2EE_PAIRING_REFUSAL_CODES,
  E2EE_PUBLIC_FAILURE_CODES,
  decodeE2eeIpcError,
  encodeE2eeIpcError
} from '@lody/shared/e2ee-ipc-error'
import { normalizeHttpsOrigin } from '@lody/shared/e2ee-remote-pairing'
import {
  makeDesktopAccountPairingHost,
  type AccountPairingCloud,
  type AccountPairingWorkspaceHint
} from '../../services/e2ee-account-pairing-host.mjs'
import {
  abandonAccountVaultReplacement,
  beginAccountVaultReplacement,
  continueAccountVaultReplacement,
  defaultPasskeyLabel,
  enrollRecoveryPasskey,
  listRecoveryPasskeys,
  passkeyLabel,
  readRecoveryFile,
  removeRecoveryPasskey,
  removeRecoveryPassword,
  createAccountRecoveryVault,
  createAccountRecoveryVaultWithPasskey,
  createAccountRecoveryVaultWithPassword,
  inspectRecoveryFile,
  recentAccountSecurityEvents,
  recoveryReplacementPlan,
  recoveryRestoreTarget,
  adoptRecoveredWorkspace,
  recoveryVaultEnabled,
  recoveryVaultFailure,
  recoveryVaultLocator,
  replaceAccountRecoveryVault,
  restoreAccountWorkspaces,
  scopedRecoveryOwner,
  saveAccountRecoveryFile,
  saveRecoveryFile,
  setRecoveryPassword,
  setupWorkspaceRecovery,
  setupWorkspacesRecovery,
  type RecoveryUnlock,
  type RecoveryVaultReplacement,
  type RecoveryWorkspaceTarget,
  type VaultReplacementCreate,
  type VaultReplacementUnlock
} from '../../services/e2ee-recovery-vault.mjs'

// Built when the dialog opens so the filter name follows the current language.
function recoveryOpenFileFilters() {
  return [
    {
      name: translateAppText('desktop.fileFilter.recoveryFile'),
      extensions: ['lodyrecovery', 'lodykey', 'json']
    }
  ]
}
type RecoveryUnlockMethod = 'file' | 'passkey' | 'password'
type RecoveryUnlockOptions = { readonly password?: string }
import { desktopPasskeyPort } from '../../services/e2ee-passkey-macos.mjs'
import { assertProductWindowSender } from '../assert-sender'
import { observeClientLossOperation } from '../../services/e2ee-client-loss-probe'
import { getIpcServiceDeps } from '../ipc-service-deps'
import { nativeLocalIdentityCandidates, removeNativeWorkspace } from './native-workspace-meta-ipc'
import {
  beginNativeWorkspaceWipe,
  detachNativeWorkspace,
  emitNativeAccessLost,
  emitNativeSenderWorkspaceClosed,
  setNativeCatchUp,
  setNativeSealingHeldListener
} from '../../services/native-encrypted-workspaces'
/** Same spacing as the JS content catch-up (RECEIVE_KEY_COOLDOWN_MS). */
const NATIVE_CATCH_UP_SPACING_MS = 3_000
import { PersonalPairingOfferSchema } from '../../services/e2ee-personal-pairing.mjs'
import { IPC_PUSH_CHANNELS } from '@lody/shared/electron-ipc'
import type {
  E2eeAppendRecordRequest,
  E2eeJoinSession,
  E2eePersonalPairingOffer
} from '@lody/cloud-api'
import type {
  E2eeMemberOffer,
  E2eeWorkspaceHistoryPage,
  E2eeWorkspaceHistoryRequest
} from '@lody/cloud-api'
import { MemberOfferSchema, decodeMemberKeyPackage } from '../../services/e2ee-member-join.mjs'
import {
  logMemberKeys,
  makeDesktopKeyDelivery,
  makeSqliteDesktopKeyDeliveryStore
} from '../../services/e2ee-key-delivery.mjs'
import { makeDesktopOpenKeyRound } from '../../services/e2ee-open-key-round.mjs'
import { makeDesktopAgentPairing } from '../../services/e2ee-agent-pairing-service.mjs'

const irohTargetSchema = z.object({
  workspaceId: z.string().min(1).max(256),
  targetMachineId: z.string().min(1).max(256)
})
const irohCallSchema = irohTargetSchema.extend({
  envelope: z.object({
    id: z.string().regex(/^[0-9a-f]{32}$/),
    frame: z
      .string()
      .min(286)
      .max(2 * 1024 * 1024)
      .regex(/^(?:[0-9a-f]{2})+$/)
  }),
  timeoutMs: z.number().int().min(1).max(60_000)
})

/** Only the typed, credential-authenticated cloud results are terminal access loss. */
type AccessLoss = 'member_removed' | 'device_revoked'
const accessLoss = (error: unknown): AccessLoss | null =>
  error instanceof E2eeMemberRemovedError
    ? 'member_removed'
    : error instanceof E2eeDeviceRevokedError
      ? 'device_revoked'
      : publicAccessLoss(error)
/** Exact local outcomes the sender gate needs at once; they never need a credential check. */
const definitiveDispatchRefusals = new Set([
  'e2ee_machine_not_shared',
  'e2ee_machine_not_owned',
  'e2ee_invalid-input'
])
const isAccessLossMessage = (error: unknown) =>
  error instanceof Error &&
  (error.message === 'e2ee_member_removed' || error.message === 'e2ee_device_revoked')
type Owner = Parameters<Parameters<typeof withDesktopE2eeAccount>[0]>[0]
/** Only the lifetime of one explicit personal approval, never a persistent gate. */
type PersonalApproval = {
  accountId: string
  generation: number
  workspaceId: string
  owner?: Owner
  cancelled: boolean
}

type RemovalFence = ReturnType<Owner['fenceLoss']>
type LossAccess = {
  accountId: string
  credential: string
  status: import('@lody/platform').E2eeRuntimeStatus
}
/**
 * A sender without a reader is refused with this identity's durable removal reason
 * when one exists. That receipt is written only after a credential-confirmed loss.
 * Without one the refusal stays the untagged, publicly sanitized `e2ee_not_open`.
 */
const refuseUnopened = (owner: Owner, workspaceId: string) =>
  Effect.flatMap(owner.bootstrap.removedReason(workspaceId), (reason) =>
    Effect.fail(
      reason
        ? Object.assign(new Error(`e2ee_${reason}`), { code: reason })
        : new Error('e2ee_not_open')
    )
  )
const observedSenders = new WeakSet<Electron.WebContents>()
/** Windows that may hold readers; they get a re-read hint when main records a loss. */
const readerWindows = new Map<number, Electron.WebContents>()
const readerLifetimes = new WeakMap<Electron.WebContents, object>()
/** Monotonic reload/crash epoch per WebContents so stale cleanup never drops a new page's reader. */
const senderEpochs = new WeakMap<Electron.WebContents, number>()
/** Readers dropped with their owner, keyed by sender and workspace, awaiting their account. */
const droppedReaders = new Map<
  string,
  { accountId: string; workspaceId: string; senderId: number; epoch?: number }
>()
let observingDroppedReaders = false
function hintDroppedReaders() {
  const { userId } = getIpcServiceDeps().authService.getCachedSessionIdentity()
  for (const [key, dropped] of droppedReaders) {
    const window = readerWindows.get(dropped.senderId)
    if (
      !window ||
      window.isDestroyed() ||
      (dropped.epoch !== undefined && (senderEpochs.get(window) ?? 1) !== dropped.epoch)
    ) {
      droppedReaders.delete(key)
      continue
    }
    if (userId !== dropped.accountId) continue
    droppedReaders.delete(key)
    try {
      window.send(IPC_PUSH_CHANNELS.e2eeAccessLost, {
        workspaceId: dropped.workspaceId,
        reason: 'reader-dropped'
      })
    } catch {
      console.warn('[E2EE] Reader reopen hint failed')
    }
  }
}
if (typeof onDesktopE2eeReadersDropped === 'function')
  onDesktopE2eeReadersDropped(({ accountId, readers }) => {
    for (const reader of readers)
      if (reader.senderId > 0)
        droppedReaders.set(`${reader.senderId}\0${reader.workspaceId}`, { accountId, ...reader })
    const auth = getIpcServiceDeps().authService
    if (!observingDroppedReaders && typeof auth.subscribeCachedSessionIdentity === 'function') {
      observingDroppedReaders = true
      auth.subscribeCachedSessionIdentity(hintDroppedReaders)
    }
    hintDroppedReaders()
  })
function pairingSession(value: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value))
    throw new Error('e2ee_invalid-input')
}
/** Routing hints from the renderer's workspace list; every genesis is still verified. */
function pairingHints(value: unknown): AccountPairingWorkspaceHint[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error('e2ee_invalid-input')
  return value.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.workspaceId !== 'string' ||
      item.workspaceId.length === 0 ||
      item.workspaceId.length > 256 ||
      typeof item.name !== 'string' ||
      item.name.length > 256 ||
      typeof item.genesisHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(item.genesisHash)
    )
      throw new Error('e2ee_invalid-input')
    return {
      workspaceId: item.workspaceId,
      name: item.name,
      genesisHash: item.genesisHash,
      ...(typeof item.membershipId === 'string' && /^[0-9a-f]{32}$/.test(item.membershipId)
        ? { membershipId: item.membershipId }
        : {})
    }
  })
}
/** The journal holds no secret, but stays private to this user like the rest of E2EE state. */
function openPairingDatabase(path: string) {
  const db = new DatabaseSync(path)
  chmodSync(path, 0o600)
  return db
}
function liveAccountPairingCloud(accountId: string): AccountPairingCloud {
  const current = Effect.flatMap(
    Effect.tryPromise({ try: () => desktopE2eeCloudClient(), catch: (error) => error }),
    (cloud) =>
      cloud.accountId === accountId
        ? Effect.succeed(cloud.client)
        : Effect.fail(new Error('e2ee_account_mismatch'))
  )
  return {
    history: (request) => Effect.flatMap(current, (client) => client.history(request)),
    appendRecord: (request) => Effect.flatMap(current, (client) => client.appendRecord(request)),
    historyBatch: (items) =>
      Effect.flatMap(current, (client) =>
        typeof client.historyBatch === 'function'
          ? client.historyBatch(items)
          : Effect.fail(new Error('e2ee_batch_unsupported'))
      ),
    appendRecordsBatch: (items) =>
      Effect.flatMap(current, (client) =>
        typeof client.appendRecordsBatch === 'function'
          ? client.appendRecordsBatch(items)
          : Effect.fail(new Error('e2ee_batch_unsupported'))
      ),
    joinSource: (workspaceId, genesis, access) =>
      LedgerJoinSource.of({
        readRecords: (fromIndex, limit) =>
          Effect.flatMap(current, (client) =>
            client.joinSource(workspaceId, genesis, access).readRecords(fromIndex, limit)
          ).pipe(
            Effect.mapError((cause) =>
              cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
            )
          ),
        readSnapshot: (stateDigest, budget) =>
          Effect.flatMap(current, (client) =>
            client.joinSource(workspaceId, genesis, access).readSnapshot(stateDigest, budget)
          ).pipe(
            Effect.mapError((cause) =>
              cause instanceof LedgerLogError ? cause : new LedgerLogError({ cause })
            )
          )
      }),
    keyServices: (access) =>
      Effect.map(current, (client) => ({
        mailbox: (signal: AbortSignal) => client.mailbox(access, signal),
        staging: (signal: AbortSignal) => client.staging(access, signal),
        history: (signal: AbortSignal) => (request: E2eeWorkspaceHistoryRequest) =>
          client.history(request, signal)
      })),
    pairingSubmit: (request) => Effect.flatMap(current, (client) => client.pairingSubmit(request)),
    pairingRead: (request) => Effect.flatMap(current, (client) => client.pairingRead(request)),
    pairingDecline: (request) =>
      Effect.flatMap(current, (client) => client.pairingDecline(request)),
    pairingPublish: (request) =>
      Effect.flatMap(current, (client) => client.pairingPublish(request)),
    pairingClaim: (request) => Effect.flatMap(current, (client) => client.pairingClaim(request))
  }
}
/** Resolves an iroh route under the account lock; no network wait happens here. */
/** How long an iroh call may wait for the account lock before Streams takes it. */
const IROH_ROUTE_BUDGET_MS = 250

async function irohRoute(
  id: ReturnType<typeof sender>,
  workspaceId: string,
  targetMachineId: string,
  passive = false
) {
  const target = irohTargetSchema.parse({ workspaceId, targetMachineId })
  return withDesktopE2eeAccount(
    (owner) =>
      owner.readers.get(target.workspaceId)?.has(id)
        ? passive
          ? owner.host.irohPeek(target.workspaceId, target.targetMachineId)
          : owner.host.irohPrepare(target.workspaceId, target.targetMachineId)
        : refuseUnopened(owner, target.workspaceId),
    target.workspaceId,
    false
  ).catch(() => undefined)
}

function sender() {
  const { event } = getIpcContext()
  assertProductWindowSender(event)
  if (isLocalPlatform()) throw new Error('e2ee_unavailable')
  if (!observedSenders.has(event.sender)) {
    observedSenders.add(event.sender)
    senderEpochs.set(event.sender, 1)
    const id = event.sender.id
    readerWindows.set(id, event.sender)
    const release = () => {
      const epoch = senderEpochs.get(event.sender) ?? 1
      senderEpochs.set(event.sender, epoch + 1)
      readerLifetimes.delete(event.sender)
      releaseDesktopE2eeReader(id, epoch)
    }
    event.sender.once('destroyed', () => {
      readerWindows.delete(id)
      release()
    })
    event.sender.on('render-process-gone', release)
    event.sender.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) release()
    })
  }
  if (!readerLifetimes.has(event.sender)) readerLifetimes.set(event.sender, {})
  return event.sender.id
}
/** Main-owned reader for a joined member's first full round after its key is installed. */
const MEMBER_SETTLE_READER = -1
/** Management commands whose own ledger record publishes the next epoch. */
const EPOCH_PUBLISHING_COMMANDS: ReadonlySet<string> = new Set<
  import('../../services/e2ee-management.mjs').DesktopE2eeManagementCommand['type']
>(['rotate', 'revokeAndRotate', 'revokeCloudMachine'])
const REFRESH_KEY_MODES: ReadonlySet<unknown> = new Set<E2eeRefreshKeyMode>([
  'none',
  'receive',
  'distribute',
  'full'
])
/** Public reason code only: never key bytes, tokens, causes or plaintext. */
const keyDeliveryCode = (cause: unknown) => {
  const loss = accessLoss(cause)
  if (loss) return `e2ee_${loss}`
  const message = cause instanceof Error ? cause.message : ''
  // Some public messages append guidance after the code (`e2ee_restart-required: …`).
  return /^(e2ee_[a-z0-9_-]{1,64})(?=$|:)/.exec(message)?.[1] ?? 'e2ee_key_delivery_failed'
}
const keyDeliveryDevice = (keyPackageHex: string) => {
  try {
    return Buffer.from(
      deviceIdOf(decodeMemberKeyPackage(keyPackageHex).request.keyBundle)
    ).toString('hex')
  } catch {
    return ''
  }
}
/** Explicit operations only: no arbitrary signing, secret export or unbound identity generation. */
export class E2eeIpc extends ProductWindowIpcService {
  static override readonly groupName = 'e2ee'
  // The decorator logs rejected errors. Retain only the latest local diagnostic
  // here, never on the cause-bearing Error passed to that logging/IPC boundary.
  private pairingFailure: unknown
  // Retain every pending raw cleanup. After failure the native fence still
  // owns the identity; settling this task is not proof of safe handoff.
  private readonly dispatchCleanups = new Map<
    RemovalFence,
    { done: Promise<void>; diagnostic?: unknown }
  >()
  private cleanupDiagnostic(code: 'e2ee_cleanup_pending' | 'e2ee_cleanup_failed', cause?: unknown) {
    const diagnostic = cause ?? Object.assign(new Error(code), { code })
    this.pairingFailure = diagnostic
    try {
      console.warn('[E2EE] access-loss-cleanup', { code })
    } catch {
      /* diagnostic sinks cannot break custody */
    }
    return diagnostic
  }
  private retainDispatchCleanup(access: LossAccess, reason: AccessLoss, fence: RemovalFence) {
    if (fence.completed || this.dispatchCleanups.has(fence)) return
    const slot = { done: Promise.resolve(), diagnostic: undefined as unknown }
    const raw = this.removeLocalWorkspace(access, reason, fence)
    slot.done = raw.then(
      () => undefined,
      (error) => {
        if (fence.completed) {
          this.dispatchCleanups.delete(fence)
          if (this.pairingFailure === slot.diagnostic) this.pairingFailure = undefined
        } else {
          slot.diagnostic = this.cleanupDiagnostic('e2ee_cleanup_failed', fence.failure ?? error)
          this.dispatchCleanups.delete(fence)
        }
      }
    )
    this.dispatchCleanups.set(fence, slot)
    // Diagnostic deadline only: never interrupt raw erase or release its fence.
    void runDesktopE2eeOperation(
      access.accountId,
      Effect.raceFirst(
        Effect.as(
          Effect.promise(() => slot.done),
          false
        ),
        Effect.as(Effect.sleep('5 seconds'), true)
      )
    )
      .then((pending) => {
        if (pending && this.dispatchCleanups.get(fence) === slot && !fence.completed)
          slot.diagnostic = this.cleanupDiagnostic('e2ee_cleanup_pending')
      })
      .catch(() => {
        if (this.dispatchCleanups.get(fence) === slot && !fence.completed)
          slot.diagnostic = this.cleanupDiagnostic('e2ee_cleanup_pending')
      })
  }
  private readonly readerOwners = new WeakMap<object, string>()
  private readonly dispatchReaderTokens = new WeakMap<
    Map<number, number>,
    WeakMap<Electron.WebContents, object>
  >()
  private readonly personalApprovals = new Set<PersonalApproval>()
  private personalApprovalLive(approval: PersonalApproval, owner?: Owner) {
    const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
    return (
      !approval.cancelled &&
      identity.userId === approval.accountId &&
      identity.generation === approval.generation &&
      (!owner ||
        (owner.accountId === approval.accountId && (!approval.owner || owner === approval.owner)))
    )
  }
  private assertPersonalApproval(approval: PersonalApproval) {
    if (!this.personalApprovalLive(approval)) throw new Error('e2ee_account_mismatch')
  }
  // Member and account-pairing key delivery after admission is owned by main, not by a
  // renderer request (`services/e2ee-key-delivery.mts`). The clock and timers stay
  // replaceable here for the owning tests; the handle never keeps the process alive.
  private keyDeliveryNow = () => Date.now()
  private keyDeliveryTimers = {
    set: (run: () => void, ms: number): unknown => {
      const timer = setTimeout(run, ms)
      timer.unref?.()
      return timer
    },
    clear: (timer: unknown) => clearTimeout(timer as ReturnType<typeof setTimeout>)
  }
  private readonly pendingInlineHistory = new Map<string, E2eeWorkspaceHistoryPage>()
  /**
   * Appends the record every directly signed admission must follow (the position-1
   * `[9, [1, 2]]` declaration or a due checkpoint) and reads it back. An uncertain
   * append is reconciled by the verified refresh; the admission itself then fails
   * closed if the prefix is still missing.
   */
  private async appendWriterPrefix(
    workspaceId: string,
    cloud: Awaited<ReturnType<typeof desktopE2eeCloudClient>>,
    prepare: () => Promise<E2eeAppendRecordRequest | null>
  ) {
    for (let step = 0; step < 2; step++) {
      const pending = await prepare()
      if (!pending) return
      try {
        const appended = await Effect.runPromise(cloud.client.appendRecord(pending))
        if (appended?.status === 'committed')
          this.retainInlineHistory(workspaceId, appended.historyPage)
      } catch (cause) {
        this.pairingFailure = cause
      }
      await this.refresh(workspaceId, { keyMode: 'none' })
    }
  }
  private retainInlineHistory(workspaceId: string, page: E2eeWorkspaceHistoryPage | undefined) {
    if (page && page.workspaceId === workspaceId && page.recordsHex.length > 0)
      this.pendingInlineHistory.set(workspaceId, page)
  }
  private readonly keyDeliveryStore = makeSqliteDesktopKeyDeliveryStore((accountId) => {
    const pairing = desktopAccountPairingDatabase(accountId)
    const hash = createHash('sha256').update(accountId).digest('hex').slice(0, 16)
    return pairing.endsWith('account-pairing.sqlite')
      ? join(dirname(pairing), 'key-delivery.sqlite')
      : join(dirname(pairing), `key-delivery-${hash}.sqlite`)
  })
  private readonly keyDelivery = makeDesktopKeyDelivery({
    identity: () => getIpcServiceDeps().authService.getCachedSessionIdentity(),
    now: () => this.keyDeliveryNow(),
    timers: () => this.keyDeliveryTimers,
    remember: (cause) => {
      this.pairingFailure = cause
    },
    code: keyDeliveryCode,
    scope: (workspaceId) => this.memberScope(workspaceId),
    cloud: desktopE2eeCloudClient,
    run: runDesktopE2eeOperation,
    store: this.keyDeliveryStore
  })
  private readonly openKeyRound = makeDesktopOpenKeyRound({
    identity: () => getIpcServiceDeps().authService.getCachedSessionIdentity(),
    now: () => this.keyDeliveryNow(),
    timers: () => this.keyDeliveryTimers,
    scope: (workspaceId, identity) => this.memberScope(workspaceId, identity),
    cloud: desktopE2eeCloudClient,
    run: runDesktopE2eeOperation
  })
  /** Synchronization point for the owning tests; opens never await the round. */
  protected openKeyRoundIdle(accountId: string, workspaceId: string) {
    return this.openKeyRound.idle(accountId, workspaceId)
  }
  /** Wires E2EE wake recovery to the single power-lifecycle coalescer; caller owns disposal. */
  bindPowerLifecycle(): () => void {
    const unsubscribe =
      subscribePowerLifecycle?.((event) => {
        if (event.kind !== 'wake') return
        this.keyDelivery.wake(event.sleptAt)
        resetDesktopE2eeIrohOnWake?.()
      }) ?? (() => {})
    return () => {
      unsubscribe()
      this.keyDeliveryStore.close()
    }
  }
  private readonly agentPairing = makeDesktopAgentPairing({
    withAccount: withDesktopE2eeAccount,
    cloud: desktopE2eeCloudClient,
    cli: () => getIpcServiceDeps().cliService,
    refuseUnopened,
    remember: (cause) => {
      this.pairingFailure = cause
    },
    latestFailure: () => this.pairingFailure,
    // Late-bound: the same renderer-facing status and refresh, under this sender.
    status: (workspaceId) => this.status(workspaceId),
    retainInlineHistory: (workspaceId, page) => this.retainInlineHistory(workspaceId, page),
    refresh: (workspaceId, options) => this.refresh(workspaceId, options),
    remoteMachineEndpoints: () => {
      const deploymentUrl = normalizeHttpsOrigin(import.meta.env.VITE_CONVEX_DEPLOY_URL)
      const ingressUrl = normalizeHttpsOrigin(import.meta.env.VITE_SERVER_URL)
      return deploymentUrl && ingressUrl ? { deploymentUrl, ingressUrl } : null
    }
  })
  private trackKeyDelivery(
    accountId: string,
    workspaceId: string,
    requestId: string,
    device: string
  ) {
    return this.keyDelivery.track(accountId, workspaceId, requestId, device)
  }
  /** Synchronization point for the owning tests; production callers never await delivery.
   * Protected, not public: public instance methods are renderer-facing IPC. */
  protected keyDeliveryIdle(accountId: string, workspaceId: string) {
    return this.keyDelivery.idle(accountId, workspaceId)
  }
  /** Ends deliveries and in-flight personal approvals of a removed or reset workspace
   * (all accounts when `accountId` is absent, every workspace when `workspaceId` is too). */
  private dropKeyDeliveryWorkspace(workspaceId?: string, accountId?: string) {
    // Invalidate pending approvals too: reset may arrive before any slot exists.
    for (const approval of this.personalApprovals)
      if (
        (workspaceId === undefined || approval.workspaceId === workspaceId) &&
        (accountId === undefined || approval.accountId === accountId)
      )
        approval.cancelled = true
    this.keyDelivery.dropWorkspace(workspaceId, accountId)
  }
  /** Terminal access loss ends local custody: from a typed cause, or, with `confirm`,
   * through this device's credential after another failure. Returns if access remains. */
  private async endOnAccessLoss(
    access: Awaited<ReturnType<E2eeIpc['memberAccess']>>,
    cloud: Awaited<ReturnType<typeof desktopE2eeCloudClient>>,
    cause: unknown,
    confirm: boolean
  ) {
    let loss = accessLoss(cause)
    if (!loss && confirm)
      try {
        await Effect.runPromise(
          cloud.client.contentStreamsToken({
            workspaceId: access.workspaceId,
            credential: access.credential
          })
        )
      } catch (checked) {
        loss = accessLoss(checked)
      }
    if (loss) await this.removeLocalWorkspace(access, loss)
  }
  /** Per workspace: the native engine catch-up in flight and when the last one ended. */
  private readonly nativeCatchUps = new Map<string, { flight?: Promise<void>; last?: number }>()
  /** Registered once per IPC service; main has exactly one. */
  protected readonly nativeCatchUpRegistered = setNativeCatchUp((workspaceId) =>
    this.nativeCatchUp(workspaceId)
  )
  protected readonly nativeSealingHeldRegistered = setNativeSealingHeldListener(
    (workspaceId, held) => this.notifyNativeSealingHeld(workspaceId, held)
  )
  private notifyNativeSealingHeld(workspaceId: string, held: boolean) {
    const accountId = getIpcServiceDeps().authService.getCachedSessionIdentity().userId
    if (!accountId) return
    for (const [senderId, window] of readerWindows) {
      if (window.isDestroyed()) continue
      if (countDesktopE2eeReaders(accountId, workspaceId, senderId) <= 0) continue
      try {
        window.send(IPC_PUSH_CHANNELS.e2eeSealingHeld, { workspaceId, held })
      } catch {
        console.warn('[E2EE] Sealing-held hint failed')
      }
    }
  }
  /**
   * The native engine holds a room it cannot open yet (a rotation or admission the
   * Streams data reached first): main ingests the ledger and receives this device's
   * key, spaced and single-flight like the JS content catch-up. The host's
   * verified-change hook then reinstalls the engine keyring.
   */
  private nativeCatchUp(workspaceId: string) {
    let slot = this.nativeCatchUps.get(workspaceId)
    if (!slot) this.nativeCatchUps.set(workspaceId, (slot = {}))
    if (slot.flight) return
    const current = slot
    const wait =
      current.last === undefined
        ? 0
        : Math.min(
            NATIVE_CATCH_UP_SPACING_MS,
            current.last + NATIVE_CATCH_UP_SPACING_MS - Date.now()
          )
    current.flight = (async () => {
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      const cloud = await desktopE2eeCloudClient()
      const scope = this.memberScope(workspaceId)
      await this.keyDelivery.ingest(cloud.accountId, workspaceId, scope, cloud)
      const work = await scope((owner) =>
        owner.readers.get(workspaceId)?.size
          ? Effect.map(owner.bootstrap.deviceCredential(workspaceId), (credential) =>
              owner.host.receiveKeys(
                workspaceId,
                (signal) => cloud.client.mailbox({ workspaceId, credential }, signal),
                (signal) => cloud.client.staging({ workspaceId, credential }, signal)
              )
            )
          : Effect.fail(new Error('e2ee_not_open'))
      )
      await runDesktopE2eeOperation(cloud.accountId, work)
    })()
      .catch(() => {})
      .finally(() => {
        current.flight = undefined
        current.last = Date.now()
      })
  }
  private readonly settling = new Map<string, Promise<void>>()
  /** Synchronization point for the owning tests; claims never await settlement. */
  protected memberSettleIdle(accountId: string, workspaceId: string) {
    return this.settling.get(`${accountId}\n${workspaceId}`) ?? Promise.resolve()
  }
  /** After a member's claim installs its key: one full round under a main-owned reader
   * flushes its installation report and runs distribution/repair, off the ready path. */
  private async settleMemberInstall(
    accountId: string,
    workspaceId: string,
    scope: ReturnType<E2eeIpc['memberScope']>,
    cloud: Awaited<ReturnType<typeof desktopE2eeCloudClient>>
  ) {
    const key = `${accountId}\n${workspaceId}`
    if (this.settling.has(key)) return
    this.settling.set(key, Promise.resolve())
    try {
      await scope((owner) =>
        owner.accountId === accountId
          ? Effect.sync(() => {
              const readers = owner.readers.get(workspaceId) ?? new Map<number, number>()
              readers.set(MEMBER_SETTLE_READER, (readers.get(MEMBER_SETTLE_READER) ?? 0) + 1)
              owner.readers.set(workspaceId, readers)
            })
          : Effect.fail(new Error('e2ee_account_mismatch'))
      )
    } catch (cause) {
      this.settling.delete(key)
      this.pairingFailure = cause
      return
    }
    const settled = (async () => {
      try {
        const work = await scope((owner) =>
          Effect.map(owner.bootstrap.deviceCredential(workspaceId), (credential) =>
            owner.host.keyRound(
              workspaceId,
              (signal) => cloud.client.mailbox({ workspaceId, credential }, signal),
              (signal) => cloud.client.staging({ workspaceId, credential }, signal),
              (signal) => (request) => cloud.client.history(request, signal)
            )
          )
        )
        await runDesktopE2eeOperation(accountId, work)
      } catch (cause) {
        // The key is installed; a later full round retries the report and distribution.
        this.pairingFailure = cause
      } finally {
        await this.releaseMainReader(accountId, workspaceId, scope, MEMBER_SETTLE_READER)
        this.settling.delete(key)
      }
    })()
    this.settling.set(key, settled)
  }
  /** Drop one main-owned reader; the last reader out drains and closes the workspace. */
  private async releaseMainReader(
    accountId: string,
    workspaceId: string,
    scope: ReturnType<E2eeIpc['memberScope']>,
    reader: number
  ) {
    try {
      const cleanup = await scope((owner) =>
        Effect.gen(function* () {
          const readers = owner.readers.get(workspaceId)
          const count = readers?.get(reader) ?? 0
          if (count > 1) readers!.set(reader, count - 1)
          else readers?.delete(reader)
          if (readers?.size === 0) {
            const drain = yield* owner.host.beginCloseWorkspace(workspaceId)
            owner.readers.delete(workspaceId)
            return drain
          }
          return Effect.void
        })
      )
      await runDesktopE2eeOperation(accountId, cleanup)
    } catch (cause) {
      this.pairingFailure = cause
    }
  }
  private readerAccount(workspaceId: string, reader: number) {
    return this.memberScope(workspaceId)((owner) =>
      owner.readers.get(workspaceId)?.has(reader)
        ? Effect.succeed(owner.accountId)
        : refuseUnopened(owner, workspaceId)
    )
  }
  private readerOwner(owner: object) {
    let id = this.readerOwners.get(owner)
    if (!id) {
      id = randomUUID()
      this.readerOwners.set(owner, id)
    }
    return id
  }
  /** `identity` lets one operation bind a later owner to the sign-in it started under. */
  private memberScope(
    workspaceId: string,
    identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
  ) {
    const auth = getIpcServiceDeps().authService
    let original: Owner | undefined
    return <A>(work: (owner: Owner) => Effect.Effect<A, unknown>, create = false) =>
      withDesktopE2eeAccount(
        (owner) => {
          const latest = auth.getCachedSessionIdentity()
          if (
            !identity.userId ||
            owner.accountId !== identity.userId ||
            latest.userId !== identity.userId ||
            latest.generation !== identity.generation ||
            (original && original !== owner)
          )
            return Effect.fail(new Error('e2ee_account_mismatch'))
          original ??= owner
          return work(owner)
        },
        workspaceId,
        create
      )
  }
  private async memberAccess(
    workspaceId: string,
    reader: number,
    scope = this.memberScope(workspaceId)
  ) {
    return scope((owner) =>
      Effect.gen(function* () {
        if (!owner.readers.get(workspaceId)?.has(reader))
          return yield* refuseUnopened(owner, workspaceId)
        return {
          accountId: owner.accountId,
          workspaceId,
          credential: yield* owner.bootstrap.deviceCredential(workspaceId),
          status: yield* owner.host.status(workspaceId)
        }
      })
    )
  }
  private memberResult<A>(
    access: Awaited<ReturnType<E2eeIpc['memberAccess']>>,
    request: Effect.Effect<A, unknown>
  ) {
    return Effect.runPromise(request).catch((error) => {
      if (accessLoss(error)) return this.removeLocalWorkspace(access, accessLoss(error)!)
      throw error
    })
  }
  private async permissionHistory(
    workspaceId: string,
    cloud: Awaited<ReturnType<typeof desktopE2eeCloudClient>>
  ) {
    const pages: E2eeWorkspaceHistoryPage[] = []
    let cursor: string | undefined
    for (let index = 0; index < 256; index++) {
      const page = await Effect.runPromise(
        cloud.client.history({
          workspaceId,
          ...(cursor ? { cursor } : {}),
          ...(pages[0] ? { checkpoint: pages[0].checkpoint } : {})
        })
      )
      pages.push(page)
      if (page.nextCursor === null) return pages
      cursor = page.nextCursor
    }
    throw new Error('e2ee_ledger_budget_exceeded')
  }
  @IpcMethod()
  async createMemberInvitation(input: {
    workspaceId: string
    mode: 'email' | 'link'
    email?: string
  }) {
    const id = sender()
    const scope = this.memberScope(input.workspaceId)
    if (input.mode !== 'email' && input.mode !== 'link') throw new Error('e2ee_invalid-input')
    const access = await this.memberAccess(input.workspaceId, id, scope)
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    const offer = await scope((owner) =>
      owner.accountId === access.accountId && owner.readers.get(input.workspaceId)?.has(id)
        ? owner.host.memberOffer(input.workspaceId, input.mode, Date.now() + 48 * 60 * 60 * 1000)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    const result = await this.memberResult(
      access,
      cloud.client.memberCreateInvitation({
        ...access,
        offer,
        ...(input.email === undefined ? {} : { email: input.email })
      })
    ).catch((error: unknown) => {
      // An applicant of this email's earlier invitation is still waiting: the renderer tells
      // the administrator to settle that request first. Only this mapped code crosses.
      if ((error as { code?: unknown })?.code === 'e2ee_member_invitation_request_pending')
        throw new Error('e2ee_member_invitation_request_pending')
      throw error
    })
    const stored = result.offer.token === offer.token
    // Inviting an email again answers with its earlier invitation.
    if (
      result.offer.workspaceId !== offer.workspaceId ||
      result.offer.genesisHash !== offer.genesisHash ||
      (!stored && (input.mode === 'link' || result.offer.mode !== 'email'))
    )
      throw new Error('e2ee_conflict')
    // A link's pins must not pass through the relay, which could have changed the
    // checkpoint: hand out what this device signed.
    return stored ? offer : result.offer
  }
  @IpcMethod()
  async pendingMemberJoin(workspaceId: string) {
    sender()
    const scope = this.memberScope(workspaceId)
    return scope((owner) =>
      Effect.gen(function* () {
        const upgradeHalted = yield* owner.bootstrap.isMemberJoinUpgradeHalted(workspaceId)
        const pending = yield* owner.bootstrap.pendingMemberJoin(workspaceId)
        if (pending && !pending.legacy) {
          return {
            offer: pending.offer,
            requestId: pending.keyPackageHex
              ? Buffer.from(
                  decodeMemberKeyPackage(pending.keyPackageHex).request.requestId.toBytes()
                ).toString('hex')
              : null,
            ...(pending.keyPackageHex
              ? { safetyNumber: memberSafetyNumber(pending.keyPackageHex) }
              : {}),
            ...(pending.submitted ? {} : { submitted: false }),
            ...(upgradeHalted ? { upgradeRequired: true } : {})
          }
        }
        return upgradeHalted
          ? { offer: null as never, requestId: null, upgradeRequired: true }
          : null
      })
    ).catch((error) => {
      if (error instanceof Error && error.message === 'e2ee_missing-binding') return null
      throw error
    })
  }
  @IpcMethod()
  async cancelPendingMemberJoin(workspaceId: string, expectedRequestId?: string) {
    sender()
    const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
    const scope = this.memberScope(workspaceId, identity)
    const cloud = await desktopE2eeCloudClient()
    let pending: Awaited<
      ReturnType<
        Owner['bootstrap']['pendingMemberJoin'] extends (
          ...a: never[]
        ) => Effect.Effect<infer R, unknown>
          ? () => Promise<R>
          : never
      >
    >
    try {
      pending = await scope((owner) =>
        owner.accountId === cloud.accountId
          ? owner.bootstrap.pendingMemberJoin(workspaceId)
          : Effect.fail(new Error('e2ee_account_mismatch'))
      )
    } catch (error) {
      if (error instanceof Error && error.message === 'e2ee_missing-binding')
        return { state: 'cancelled' }
      throw error
    }
    if (!pending) return { state: 'cancelled' }
    if (expectedRequestId !== undefined) {
      const actualRequestId = pending.keyPackageHex
        ? Buffer.from(
            decodeMemberKeyPackage(pending.keyPackageHex).request.requestId.toBytes()
          ).toString('hex')
        : null
      if (actualRequestId !== expectedRequestId) throw new Error('e2ee_conflict')
    }
    const retired = pending.keyPackageHex
      ? await Effect.runPromise(
          cloud.client.memberRetire({
            token: pending.offer.token,
            keyPackageHex: pending.keyPackageHex,
            cancelPending: true
          })
        )
      : { state: 'cancelled' as const }
    if (retired.state !== 'cancelled') return { state: retired.state }
    await scope((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.retireMemberJoin(pending)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    return { state: 'cancelled' }
  }
  /** A new invitation can reach a removed member before any refresh or token request has
   * told this device. Its accepted earlier join would refuse the offer as a conflict, so
   * this device's credential confirms the removal first; local removal erases that join.
   * A membership that is still current keeps the conflict. Returns whether it was removed.
   * A removal this device already recorded but could not finish erasing (a busy lease or an
   * unavailable key store) resumes from its durable receipt here: nothing else reopens a
   * workspace the member has lost, so without this the new invitation would stay refused. */
  private async endRemovedMemberJoin(
    workspaceId: string,
    scope: ReturnType<E2eeIpc['memberScope']>,
    cloud: Awaited<ReturnType<typeof desktopE2eeCloudClient>>
  ) {
    const recorded = await scope((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.removedReason(workspaceId)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    if (recorded) {
      await cleanupRemovedDesktopWorkspace({
        accountId: cloud.accountId,
        workspaceId,
        reason: recorded
      })
      return true
    }
    const access = await scope((owner) =>
      owner.accountId === cloud.accountId
        ? Effect.gen(function* () {
            if (!(yield* owner.bootstrap.acceptedMemberJoin(workspaceId))) return null
            return {
              accountId: owner.accountId,
              workspaceId,
              credential: yield* owner.bootstrap.deviceCredential(workspaceId),
              status: yield* owner.host.status(workspaceId)
            }
          })
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    if (!access) return false
    try {
      await this.endOnAccessLoss(access, cloud, undefined, true)
    } catch (error) {
      if (error instanceof Error && error.message === 'e2ee_member_removed') return true
      throw error
    }
    return false
  }
  @IpcMethod()
  async prepareMemberJoin(
    source: E2eeMemberOffer,
    options?: { readonly linkSecret?: string }
  ): Promise<E2eeMemberJoinReceipt> {
    sender()
    const offer = MemberOfferSchema.parse(source)
    const linkSecret =
      options?.linkSecret === undefined
        ? undefined
        : z.string().min(1).max(64).parse(options.linkSecret)
    const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
    const scope = this.memberScope(offer.workspaceId, identity)
    const cloud = await desktopE2eeCloudClient()
    const pending = await scope(
      (owner) =>
        owner.accountId === cloud.accountId
          ? owner.bootstrap.pendingMemberJoin(offer.workspaceId)
          : Effect.fail(new Error('e2ee_account_mismatch')),
      true
    )
    if (pending && JSON.stringify(pending.offer) !== JSON.stringify(offer)) {
      const retired = pending.keyPackageHex
        ? await Effect.runPromise(
            cloud.client.memberRetire({
              token: pending.offer.token,
              keyPackageHex: pending.keyPackageHex
            })
          )
        : { state: 'cancelled' }
      if (retired.state !== 'cancelled') throw new Error('e2ee_original_join_pending')
      await scope((owner) =>
        owner.accountId === cloud.accountId
          ? owner.bootstrap.retireMemberJoin(pending)
          : Effect.fail(new Error('e2ee_account_mismatch'))
      )
    }
    // Removal cleanup replaces the account owner. The new join binds to the current owner,
    // still under the sign-in generation this operation started with.
    const joining = (await this.endRemovedMemberJoin(offer.workspaceId, scope, cloud))
      ? this.memberScope(offer.workspaceId, identity)
      : scope
    const original = await joining((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.prepareMemberJoin(offer)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    const persistedPending = await joining((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.pendingMemberJoin(offer.workspaceId)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    const persistedRequestMac =
      persistedPending &&
      !persistedPending.legacy &&
      persistedPending.offer.token === offer.token &&
      persistedPending.keyPackageHex === original.keyPackageHex
        ? persistedPending.requestMac
        : undefined
    const computedRequestMac =
      linkSecret === undefined
        ? undefined
        : computeMemberJoinRequestMac({
            linkSecret,
            workspaceId: offer.workspaceId,
            genesisHash: offer.genesisHash,
            token: offer.token,
            keyPackageHex: original.keyPackageHex
          })
    const requestMac = persistedRequestMac ?? computedRequestMac
    if (requestMac !== undefined && persistedRequestMac === undefined) {
      await joining((owner) =>
        owner.accountId === cloud.accountId
          ? owner.bootstrap.recordMemberJoinRequestMac(
              offer.workspaceId,
              original.keyPackageHex,
              requestMac
            )
          : Effect.fail(new Error('e2ee_account_mismatch'))
      )
    }
    const result = await Effect.runPromise(
      cloud.client.memberSubmit({
        token: offer.token,
        keyPackageHex: original.keyPackageHex,
        ...(requestMac === undefined ? {} : { requestMac })
      })
    ).catch((error) => {
      if ((error as { code?: unknown })?.code === 'already_member')
        throw new Error('already_member')
      throw error
    })
    if (
      result.accountId !== cloud.accountId ||
      result.workspaceId !== offer.workspaceId ||
      result.keyPackageHex !== original.keyPackageHex
    )
      throw new Error('e2ee_conflict')
    await joining((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.markMemberJoinSubmitted(offer.workspaceId, original.keyPackageHex)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    return result
  }
  @IpcMethod()
  async memberJoinRequests(workspaceId: string) {
    const id = sender()
    const scope = this.memberScope(workspaceId)
    const access = await this.memberAccess(workspaceId, id, scope)
    // The admission worker and team settings poll here; that drives due delivery retries.
    this.keyDelivery.retryDue(access.accountId, workspaceId)
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    const result = await this.memberResult(access, cloud.client.memberPending(access))
    const items: typeof result.items = []
    for (const item of result.items) {
      if (item.workspaceId !== workspaceId) throw new Error('e2ee_conflict')
      try {
        // Approving, refusing and key delivery all name the request by this id, so no listed
        // entry may stand for another one's signed request.
        const signed = decodeMemberKeyPackage(item.keyPackageHex).request.requestId.toBytes()
        if (Buffer.from(signed).toString('hex') !== item.requestId) throw new Error('e2ee_conflict')
        await scope((owner) =>
          owner.accountId === access.accountId && owner.readers.get(workspaceId)?.has(id)
            ? owner.host.inspectMemberAdmission(workspaceId, item.keyPackageHex)
            : Effect.fail(new Error('e2ee_account_mismatch'))
        )
        items.push(item)
      } catch (cause) {
        // One malformed or stale applicant never suppresses other requests.
        this.pairingFailure = cause
      }
    }
    return { ...result, items }
  }
  @IpcMethod()
  async approveMemberJoin(
    workspaceId: string,
    requestId: string,
    mode: 'automatic' | 'explicit',
    keyPackageHex: string
  ) {
    const id = sender()
    const scope = this.memberScope(workspaceId)
    if (mode !== 'explicit') throw new Error('e2ee_invalid-input')
    const access = await this.memberAccess(workspaceId, id, scope)
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    const material = await this.memberResult(
      access,
      cloud.client.memberRead({ ...access, requestId })
    )
    // The administrator approved one reviewed package; the relay may now return another.
    if (
      material.workspaceId !== workspaceId ||
      material.requestId !== requestId ||
      material.keyPackageHex !== keyPackageHex
    )
      throw new Error('e2ee_conflict')
    const admission = await scope((owner) =>
      owner.accountId === access.accountId && owner.readers.get(workspaceId)?.has(id)
        ? owner.host.memberAdmission(workspaceId, requestId)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    // Once signed, an admission the relay turns down can no longer be refused, so a full or
    // unpaid workspace is found out before that.
    if (
      admission === 'none' &&
      memberAdmissionBlocked(
        await this.memberResult(access, cloud.client.memberPending(access)),
        requestId
      )
    )
      throw new Error('e2ee_conflict')
    await this.appendWriterPrefix(workspaceId, cloud, () =>
      scope((owner) =>
        owner.accountId === access.accountId && owner.readers.get(workspaceId)?.has(id)
          ? owner.host.prepareWriterPrefix(workspaceId)
          : Effect.fail(new Error('e2ee_account_mismatch'))
      )
    )
    const pending = await scope((owner) =>
      owner.accountId === access.accountId && owner.readers.get(workspaceId)?.has(id)
        ? owner.host.prepareMemberAdmission(workspaceId, material.keyPackageHex)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    let primary: unknown
    if (pending) {
      try {
        const appended = await Effect.runPromise(cloud.client.appendRecord(pending))
        if (appended?.status === 'committed')
          this.retainInlineHistory(workspaceId, appended.historyPage)
      } catch (cause) {
        if (accessLoss(cause)) return this.removeLocalWorkspace(access, accessLoss(cause)!)
        primary = cause
      }
    }
    // A lost ACK is reconciled from genuine ledger history, never by signing again.
    // Ledger ingest only: key delivery must not hold the admission result.
    try {
      await this.refresh(workspaceId, { keyMode: 'none' })
    } catch (cause) {
      this.pairingFailure = cause
    }
    const result = await this.memberResult(
      access,
      cloud.client.memberRead({ ...access, requestId })
    )
    if (result.state !== 'committed') {
      if (primary !== undefined) {
        this.pairingFailure = primary
        const decoded = decodeE2eeIpcError(primary)
        if (decoded && E2EE_PUBLIC_FAILURE_CODES.has(decoded.code as never)) {
          throw new Error(encodeE2eeIpcError(decoded))
        }
        const reason =
          primary &&
          typeof primary === 'object' &&
          'reason' in primary &&
          typeof primary.reason === 'string'
            ? primary.reason
            : undefined
        throw new Error(
          reason === 'conflict'
            ? 'e2ee_conflict'
            : reason === 'unauthorized'
              ? 'e2ee_unauthorized'
              : 'e2ee_member_approval_failed'
        )
      }
      return { admitted: false, keyPending: true }
    }
    // Delivery continues in main and cannot undo admission; its state is readable below.
    const keyDelivery = this.trackKeyDelivery(
      access.accountId,
      workspaceId,
      requestId,
      keyDeliveryDevice(material.keyPackageHex)
    )
    return { admitted: true, keyPending: true, keyDelivery }
  }
  @IpcMethod()
  async memberKeyDeliveries(workspaceId: string) {
    const accountId = await this.readerAccount(workspaceId, sender())
    return { items: this.keyDelivery.list(accountId, workspaceId) }
  }
  @IpcMethod()
  async retryMemberKeyDelivery(workspaceId: string, requestId: string) {
    // Member admissions use 32-hex ids; account and personal pairing keep their journaled ids.
    if (
      typeof requestId !== 'string' ||
      !/^(?:[0-9a-f]{32}|(?:account|personal)-device-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(
        requestId
      )
    )
      throw new Error('e2ee_invalid-input')
    const accountId = await this.readerAccount(workspaceId, sender())
    // An explicit retry skips the backoff wait, never the terminal access-loss result.
    const delivery = this.keyDelivery.retryNow(accountId, workspaceId, requestId)
    if (!delivery) throw new Error('e2ee_invalid-input')
    return delivery
  }
  @IpcMethod()
  async rejectMemberJoin(workspaceId: string, requestId: string) {
    const id = sender()
    const scope = this.memberScope(workspaceId)
    const access = await this.memberAccess(workspaceId, id, scope)
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    const admission = () =>
      scope((owner) =>
        owner.accountId === access.accountId && owner.readers.get(workspaceId)?.has(id)
          ? owner.host.memberAdmission(workspaceId, requestId)
          : Effect.fail(new Error('e2ee_account_mismatch'))
      )
    // The relay may hold or already have appended the admission signed here before.
    if ((await admission()) !== 'none') {
      await this.refresh(workspaceId, { keyMode: 'none' })
      if ((await admission()) !== 'none') return { state: 'allowed' as const }
    }
    return this.memberResult(access, cloud.client.memberReject({ ...access, requestId }))
  }
  @IpcMethod()
  async revokeMemberInvitation(workspaceId: string, token: string) {
    const access = await this.memberAccess(workspaceId, sender())
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    return this.memberResult(access, cloud.client.memberRevoke({ ...access, token }))
  }
  @IpcMethod()
  async claimMemberJoin(
    workspaceId: string,
    requestId: string,
    recoveryAnchor?: { readonly checkpointPosition: number; readonly checkpointHash: string }
  ) {
    const reader = sender()
    const scope = this.memberScope(workspaceId)
    await scope(() => Effect.void)
    if (recoveryAnchor !== undefined) {
      if (
        !recoveryAnchor ||
        typeof recoveryAnchor !== 'object' ||
        !Number.isSafeInteger(recoveryAnchor.checkpointPosition) ||
        recoveryAnchor.checkpointPosition < 0 ||
        typeof recoveryAnchor.checkpointHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(recoveryAnchor.checkpointHash)
      )
        throw new Error('e2ee_invalid-input')
    }
    const cloud = await desktopE2eeCloudClient()
    // Already committed and accepted here for this exact request: the verified history is
    // local, so a retry only needs this device's key (no relay claim, history or accept).
    const upgradeHalted = await scope((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.isMemberJoinUpgradeHalted(workspaceId)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    if (upgradeHalted) throw new Error('e2ee_upgrade-required')
    const accepted = await scope((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.acceptedMemberJoin(workspaceId)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    if (accepted === requestId)
      return this.readyMemberJoin(workspaceId, requestId, reader, scope, cloud, [], true)
    const pendingBeforeClaim = await scope((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.pendingMemberJoin(workspaceId)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    ).catch((error) => {
      if (error instanceof Error && error.message === 'e2ee_missing-binding') return null
      throw error
    })
    const unsubmittedMatch =
      pendingBeforeClaim &&
      !pendingBeforeClaim.legacy &&
      !pendingBeforeClaim.submitted &&
      pendingBeforeClaim.keyPackageHex &&
      Buffer.from(
        decodeMemberKeyPackage(pendingBeforeClaim.keyPackageHex).request.requestId.toBytes()
      ).toString('hex') === requestId
        ? {
            token: pendingBeforeClaim.offer.token,
            keyPackageHex: pendingBeforeClaim.keyPackageHex,
            requestMac: pendingBeforeClaim.requestMac
          }
        : null
    const result = unsubmittedMatch
      ? await Effect.runPromise(
          cloud.client.memberSubmit({
            token: unsubmittedMatch.token,
            keyPackageHex: unsubmittedMatch.keyPackageHex,
            ...(unsubmittedMatch.requestMac === undefined
              ? {}
              : { requestMac: unsubmittedMatch.requestMac })
          })
        )
      : await Effect.runPromise(cloud.client.memberClaim({ workspaceId, requestId }))
    if (
      result.accountId !== cloud.accountId ||
      result.workspaceId !== workspaceId ||
      result.requestId !== requestId ||
      (unsubmittedMatch && result.keyPackageHex !== unsubmittedMatch.keyPackageHex)
    )
      throw new Error('e2ee_conflict')
    if (unsubmittedMatch) {
      await scope((owner) =>
        owner.accountId === cloud.accountId
          ? owner.bootstrap.markMemberJoinSubmitted(workspaceId, unsubmittedMatch.keyPackageHex)
          : Effect.fail(new Error('e2ee_account_mismatch'))
      )
    }
    if (result.state !== 'committed') {
      logMemberKeys('member-claim', requestId, { phase: 'relay', state: result.state })
      return { ready: false, state: result.state }
    }
    const pending = await scope((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.pendingMemberJoin(workspaceId)
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    if (!pending || pending.legacy) throw new Error('e2ee_missing-binding')
    const genesis = Result.getOrThrow(
      Bytes.genesisHash(Buffer.from(pending.offer.genesisHash, 'hex'))
    )
    const anchor: JoinAnchor = recoveryAnchor
      ? {
          kind: 'checkpoint',
          genesis,
          position: recoveryAnchor.checkpointPosition,
          checkpointHash: Result.getOrThrow(
            Bytes.recordHash(Buffer.from(recoveryAnchor.checkpointHash, 'hex'))
          )
        }
      : pending.offer.mode === 'email'
        ? { kind: 'first-use', genesis }
        : {
            kind: 'checkpoint',
            genesis,
            position: pending.offer.checkpointPosition,
            checkpointHash: Result.getOrThrow(
              Bytes.recordHash(Buffer.from(pending.offer.checkpointHash, 'hex'))
            )
          }
    const joined = await Effect.runPromise(
      joinWorkspaceFromAnchor({ anchor }).pipe(
        Effect.provide(
          Layer.succeed(LedgerJoinSource, cloud.client.joinSource(workspaceId, genesis))
        ),
        Effect.tapError((error) =>
          (error as { code?: unknown })?.code === 'upgrade-required'
            ? Effect.tryPromise(() =>
                scope((owner) =>
                  owner.accountId === cloud.accountId
                    ? owner.bootstrap.recordMemberJoinUpgradeHalt(workspaceId)
                    : Effect.void
                )
              ).pipe(Effect.ignore)
            : Effect.void
        ),
        Effect.mapError((error) => {
          const code = (error as { code?: unknown })?.code
          if (error instanceof PersonalHostError || typeof code === 'string')
            return new Error(`e2ee_${String(code)}`)
          return error
        })
      )
    )
    await scope((owner) =>
      owner.accountId === cloud.accountId
        ? owner.bootstrap.acceptMemberJoinCheckpoint(workspaceId, joined, {
            requireReplayedAdmission: recoveryAnchor !== undefined
          })
        : Effect.fail(new Error('e2ee_account_mismatch'))
    )
    return this.readyMemberJoin(workspaceId, requestId, reader, scope, cloud, [], true)
  }
  private async readyMemberJoin(
    workspaceId: string,
    requestId: string,
    reader: number,
    scope: ReturnType<E2eeIpc['memberScope']>,
    cloud: Awaited<ReturnType<typeof desktopE2eeCloudClient>>,
    pages: E2eeWorkspaceHistoryPage[],
    catchUp: boolean
  ) {
    const earlier = this.pairingFailure
    const ready = await this.installMemberJoin(workspaceId, reader, scope, cloud, pages, catchUp)
    // Ready only reports a current epoch key the native host installed itself.
    const failed = this.pairingFailure !== earlier ? this.pairingFailure : undefined
    logMemberKeys('member-claim', requestId, {
      phase: ready ? 'ready' : 'waiting-key',
      state: 'committed',
      ...(!ready && failed ? { code: keyDeliveryCode(failed) } : {})
    })
    return { ready, state: 'committed' as const }
  }
  private async installMemberJoin(
    workspaceId: string,
    reader: number,
    scope: ReturnType<E2eeIpc['memberScope']>,
    cloud: Awaited<ReturnType<typeof desktopE2eeCloudClient>>,
    pages: E2eeWorkspaceHistoryPage[],
    /** The accepted fast path brings no verified pages and must catch up with the relay. */
    catchUp: boolean
  ) {
    await scope((owner) =>
      Effect.gen(function* () {
        yield* owner.host.open(workspaceId)
        const readers = owner.readers.get(workspaceId) ?? new Map<number, number>()
        readers.set(reader, (readers.get(reader) ?? 0) + 1)
        owner.readers.set(workspaceId, readers)
      })
    )
    try {
      for (const page of pages)
        await scope((owner) => owner.host.ingestLedgerRecords(workspaceId, page))
      // Catch up with the relay first, so ready always means the key of the current
      // epoch. Unconfirmed freshness is not ready.
      if (catchUp) {
        let access: Awaited<ReturnType<E2eeIpc['memberAccess']>> | undefined
        try {
          access = await this.memberAccess(workspaceId, reader, scope)
          await this.keyDelivery.ingest(cloud.accountId, workspaceId, scope, cloud)
        } catch (cause) {
          // A refused catch-up may be removal: confirm with this device's credential.
          if (access) await this.endOnAccessLoss(access, cloud, cause, true)
          if (isAccessLossMessage(cause)) throw cause
          this.pairingFailure = cause
          return false
        }
      }
      try {
        const access = await this.memberAccess(workspaceId, reader, scope)
        // Receive-only: install this device's key before any distribution or repair,
        // which the full rounds of the opened workspace runtime perform afterwards.
        const work = await scope((owner) =>
          Effect.succeed(
            owner.host.receiveKeys(
              workspaceId,
              (signal) =>
                cloud.client.mailbox({ workspaceId, credential: access.credential }, signal),
              (signal) =>
                cloud.client.staging({ workspaceId, credential: access.credential }, signal)
            )
          )
        )
        await runDesktopE2eeOperation(cloud.accountId, work).catch(async (cause) => {
          await this.endOnAccessLoss(access, cloud, cause, false)
          throw cause
        })
      } catch (cause) {
        if (isAccessLossMessage(cause)) throw cause
        this.pairingFailure = cause
      }
      const ready = (await scope((owner) => owner.host.status(workspaceId))).hasCurrentKey
      // Hand reports, distribution and repair to main before this reader goes away.
      if (ready) await this.settleMemberInstall(cloud.accountId, workspaceId, scope, cloud)
      return ready
    } finally {
      try {
        const cleanup = await scope((owner) =>
          Effect.gen(function* () {
            const readers = owner.readers.get(workspaceId)
            const count = readers?.get(reader) ?? 0
            if (count > 1) readers!.set(reader, count - 1)
            else readers?.delete(reader)
            if (readers?.size === 0) {
              const drain = yield* owner.host.beginCloseWorkspace(workspaceId)
              owner.readers.delete(workspaceId)
              return drain
            }
            return Effect.void
          })
        )
        await runDesktopE2eeOperation(cloud.accountId, cleanup)
      } catch (cause) {
        this.pairingFailure = cause
      }
    }
  }
  @IpcMethod()
  async account(options?: { token?: string }) {
    sender()
    const identity = getIpcServiceDeps().authService.getCachedSessionIdentity(
      options?.token
        ? { fetchOptions: { headers: { Authorization: `Bearer ${options.token}` } } }
        : undefined
    )
    return identity.userId && identity.source
      ? { userId: identity.userId, source: identity.source }
      : null
  }
  /** Terminal remote state is the cleanup authority, not a generic request error.
   * Each original remains in its journal until its own archival succeeds. */
  private async settlePersonalJoin(
    accountId: string,
    workspaceId: string,
    pairingSessionId: string,
    status: 'cancelled' | 'conflict',
    options?: { primary?: unknown; recipientOnly?: boolean }
  ) {
    const errors: unknown[] = []
    const attempt = async (work: Parameters<typeof withDesktopE2eeAccount>[0]) => {
      try {
        await withDesktopE2eeAccount(work, workspaceId, false)
      } catch (error) {
        errors.push(error)
      }
    }
    await attempt((owner) =>
      Effect.gen(function* () {
        if (owner.accountId !== accountId)
          return yield* Effect.fail(new Error('e2ee_account_mismatch'))
        const pending = yield* owner.bootstrap.pendingPersonalJoin(workspaceId)
        // A snapshot-origin approver retains its own accepted join. Cancelling
        // somebody else's session cannot retire that origin or a newer request.
        if (pending?.pairingSessionId === pairingSessionId)
          yield* owner.bootstrap.retirePersonalJoin(workspaceId, pairingSessionId)
        return undefined
      })
    )
    if (!options?.recipientOnly)
      await attempt((owner) => {
        if (owner.accountId !== accountId) return Effect.fail(new Error('e2ee_account_mismatch'))
        if (!owner.readers.has(workspaceId)) return Effect.void
        return status === 'cancelled'
          ? owner.host.cancelPersonalPairing(workspaceId, pairingSessionId)
          : owner.host.retirePersonalPairing(workspaceId, pairingSessionId)
      })
    if (errors.length)
      this.pairingFailure = new AggregateError(
        [...(options?.primary === undefined ? [] : [options.primary]), ...errors],
        'e2ee_join_cleanup_pending'
      )
    return errors.length > 0
  }
  /** A relay slot is immutable. Different complete material cannot admit this
   * host's saved request; archive only that local attempt, retaining all originals. */
  private async foreignPersonalJoin(accountId: string, result: E2eeJoinSession) {
    return withDesktopE2eeAccount(
      (owner) =>
        Effect.gen(function* () {
          if (owner.accountId !== accountId)
            return yield* Effect.fail(new Error('e2ee_account_mismatch'))
          const pending = yield* owner.bootstrap.pendingPersonalJoin(result.workspaceId)
          if (!pending || pending.pairingSessionId !== result.pairingSessionId) return false
          if (pending.offer.genesisHash !== result.genesisHash)
            return yield* Effect.fail(new Error('e2ee_conflict'))
          // This host persists its request before joinBegin can publish it. A
          // complete relay request cannot be ours while only our pin is saved.
          if (!pending.requestHex) return true
          return (
            pending.signingPublicKey !== result.signingPublicKey ||
            pending.credentialHash !== result.credentialHash ||
            pending.requestHex !== result.requestHex
          )
        }),
      result.workspaceId,
      false
    )
  }
  @IpcMethod()
  async personalPairingOffer(workspaceId: string) {
    const id = sender()
    const saved = await withDesktopE2eeAccount(
      (owner) =>
        Effect.gen(function* () {
          if (!owner.readers.get(workspaceId)?.has(id))
            return yield* refuseUnopened(owner, workspaceId)
          return {
            accountId: owner.accountId,
            offer: yield* owner.host.personalPairingOffer(workspaceId)
          }
        }),
      workspaceId,
      false
    )
    const cloud = await desktopE2eeCloudClient().catch((error) => {
      this.pairingFailure = error
      return null
    })
    if (cloud && cloud.accountId !== saved.accountId) throw new Error('e2ee_account_mismatch')
    let result
    try {
      if (cloud)
        result = await Effect.runPromise(
          cloud.client.joinStatus({ workspaceId, pairingSessionId: saved.offer.pairingSessionId })
        )
    } catch (error) {
      // New offers need not have reached the relay. Unavailability never retires
      // the original or prevents its transfer; it is not admission authority.
      this.pairingFailure = error
    }
    if (result) {
      if (
        result.accountId !== saved.accountId ||
        result.workspaceId !== workspaceId ||
        result.pairingSessionId !== saved.offer.pairingSessionId ||
        result.genesisHash !== saved.offer.genesisHash
      )
        throw new Error('e2ee_conflict')
      if (result.status === 'cancelled' || result.status === 'conflict') {
        let primary: unknown
        if (result.status === 'conflict') {
          try {
            await this.refresh(workspaceId)
          } catch (error) {
            this.pairingFailure = error
            primary = error
          }
        }
        await this.settlePersonalJoin(
          saved.accountId,
          workspaceId,
          result.pairingSessionId,
          result.status,
          { primary }
        )
      }
    }
    return withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === saved.accountId && owner.readers.get(workspaceId)?.has(id)
          ? owner.host.personalPairingOffer(workspaceId)
          : Effect.fail(new Error('e2ee_account_mismatch')),
      workspaceId,
      false
    )
  }
  @IpcMethod()
  async pendingPersonalJoin(workspaceId: string) {
    sender()
    return withDesktopE2eeAccount(
      (owner) => owner.bootstrap.pendingPersonalJoin(workspaceId),
      workspaceId,
      false
    ).catch((error) => {
      if (error instanceof Error && error.message === 'e2ee_missing-binding') return null
      throw error
    })
  }
  private async reconcilePendingPersonalJoin(workspaceId: string) {
    const saved = await withDesktopE2eeAccount(
      (owner) =>
        Effect.map(owner.bootstrap.pendingPersonalJoin(workspaceId), (pending) => ({
          accountId: owner.accountId,
          pending
        })),
      workspaceId,
      false
    ).catch((error) => {
      if (error instanceof Error && error.message === 'e2ee_missing-binding')
        return { accountId: '', pending: null }
      throw error
    })
    if (!saved.pending) return null
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== saved.accountId) throw new Error('e2ee_account_mismatch')
    let result
    try {
      result = await Effect.runPromise(
        cloud.client.joinStatus({ workspaceId, pairingSessionId: saved.pending.pairingSessionId })
      )
    } catch (error) {
      this.pairingFailure = error
    }
    if (result) {
      if (
        result.accountId !== saved.accountId ||
        result.workspaceId !== workspaceId ||
        result.pairingSessionId !== saved.pending.pairingSessionId ||
        result.genesisHash !== saved.pending.offer.genesisHash
      )
        throw new Error('e2ee_conflict')
      if (await this.foreignPersonalJoin(saved.accountId, result))
        await this.settlePersonalJoin(
          saved.accountId,
          workspaceId,
          result.pairingSessionId,
          'conflict',
          { recipientOnly: true }
        )
      else if (result.status === 'cancelled' || result.status === 'conflict')
        await this.settlePersonalJoin(
          saved.accountId,
          workspaceId,
          result.pairingSessionId,
          result.status
        )
    }
    return withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === saved.accountId
          ? owner.bootstrap.pendingPersonalJoin(workspaceId)
          : Effect.fail(new Error('e2ee_account_mismatch')),
      workspaceId,
      false
    )
  }
  @IpcMethod()
  async preparePersonalJoin(input: E2eePersonalPairingOffer) {
    sender()
    const parsed = PersonalPairingOfferSchema.safeParse(input)
    if (!parsed.success) throw new Error('e2ee_invalid-input')
    const offer = parsed.data
    await this.reconcilePendingPersonalJoin(offer.workspaceId)
    const prepared = await withDesktopE2eeAccount(
      (owner) =>
        Effect.map(owner.bootstrap.preparePersonalJoin(offer), (request) => ({
          accountId: owner.accountId,
          request
        })),
      offer.workspaceId
    )
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== prepared.accountId) throw new Error('e2ee_account_mismatch')
    const result = await Effect.runPromise(
      cloud.client.joinBegin({ ...prepared.request, genesisHash: offer.genesisHash })
    )
    if (
      result.requestHex !== prepared.request.requestHex ||
      result.accountId !== prepared.accountId ||
      result.workspaceId !== offer.workspaceId ||
      result.genesisHash !== offer.genesisHash ||
      result.pairingSessionId !== offer.pairingSessionId ||
      result.signingPublicKey !== prepared.request.signingPublicKey ||
      result.credentialHash !== prepared.request.credentialHash
    )
      throw new Error('e2ee_conflict')
    if (result.status === 'cancelled' || result.status === 'conflict') {
      try {
        await withDesktopE2eeAccount(
          (owner) =>
            owner.accountId === prepared.accountId
              ? owner.bootstrap.retirePersonalJoin(offer.workspaceId, offer.pairingSessionId)
              : Effect.fail(new Error('e2ee_account_mismatch')),
          offer.workspaceId
        )
      } catch (error) {
        this.pairingFailure = error
      }
    }
    return {
      pairingSessionId: result.pairingSessionId,
      signingPublicKey: result.signingPublicKey,
      status: result.status
    }
  }
  @IpcMethod()
  async inspectPersonalJoin(workspaceId: string, pairingSessionId: string) {
    return (await this.readPersonalJoin(workspaceId, pairingSessionId)).preview
  }
  /** One immutable request read and its verified preview, reused by explicit approval. */
  private async readPersonalJoin(
    workspaceId: string,
    pairingSessionId: string,
    approval?: PersonalApproval
  ) {
    const id = sender()
    pairingSession(pairingSessionId)
    const service = this
    const access = await withDesktopE2eeAccount(
      (owner) =>
        Effect.gen(function* () {
          if (approval) {
            if (!service.personalApprovalLive(approval, owner))
              return yield* Effect.fail(new Error('e2ee_account_mismatch'))
            approval.owner ??= owner
          }
          if (!owner.readers.get(workspaceId)?.has(id))
            return yield* refuseUnopened(owner, workspaceId)
          return {
            accountId: owner.accountId,
            credential: yield* owner.bootstrap.deviceCredential(workspaceId)
          }
        }),
      workspaceId,
      false
    )
    if (approval) this.assertPersonalApproval(approval)
    const cloud = await desktopE2eeCloudClient()
    if (approval) this.assertPersonalApproval(approval)
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    const request = await Effect.runPromise(
      cloud.client.joinReadRequest({ workspaceId, pairingSessionId, credential: access.credential })
    )
    if (approval) this.assertPersonalApproval(approval)
    if (request.status === 'cancelled') {
      await withDesktopE2eeAccount(
        (owner) =>
          owner.accountId === access.accountId &&
          owner.readers.get(workspaceId)?.has(id) &&
          (!approval || service.personalApprovalLive(approval, owner))
            ? owner.host.cancelPersonalPairing(workspaceId, pairingSessionId)
            : Effect.fail(new Error('e2ee_account_mismatch')),
        workspaceId,
        false
      )
      throw new Error('e2ee_join_cancelled')
    }
    if (request.status === 'conflict') {
      // The service result is a hint. Only verified original history may prove
      // a signed CAS loser; key-delivery failure does not undo that proof.
      try {
        await this.refresh(workspaceId)
      } catch (error) {
        this.pairingFailure = error
      }
      await withDesktopE2eeAccount(
        (owner) =>
          owner.accountId === access.accountId &&
          owner.readers.get(workspaceId)?.has(id) &&
          (!approval || service.personalApprovalLive(approval, owner))
            ? owner.host.retirePersonalPairing(workspaceId, pairingSessionId)
            : Effect.fail(new Error('e2ee_account_mismatch')),
        workspaceId,
        false
      )
      throw new Error('e2ee_join_conflict')
    }
    const preview = await withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === access.accountId &&
        owner.readers.get(workspaceId)?.has(id) &&
        (!approval || service.personalApprovalLive(approval, owner))
          ? owner.host.previewPersonalAdmission(workspaceId, request.requestHex)
          : Effect.fail(new Error('e2ee_account_mismatch')),
      workspaceId,
      false
    )
    return { preview, request }
  }
  @IpcMethod()
  async approvePersonalJoin(workspaceId: string, pairingSessionId: string) {
    const id = sender()
    pairingSession(pairingSessionId)
    const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
    if (!identity.userId) throw new Error('e2ee_account_unavailable')
    const approval: PersonalApproval = {
      accountId: identity.userId,
      generation: identity.generation,
      workspaceId,
      cancelled: false
    }
    this.personalApprovals.add(approval)
    try {
      // The separate inspection call displays verified public evidence. This
      // explicit operation is the only one permitted to sign an admission.
      const { preview, request: material } = await this.readPersonalJoin(
        workspaceId,
        pairingSessionId,
        approval
      )
      this.assertPersonalApproval(approval)
      if (preview.pairingSessionId !== pairingSessionId) throw new Error('e2ee_conflict')
      const cloud = await desktopE2eeCloudClient()
      this.assertPersonalApproval(approval)
      const service = this
      await withDesktopE2eeAccount(
        (owner) =>
          Effect.gen(function* () {
            if (
              owner.accountId !== cloud.accountId ||
              !owner.readers.get(workspaceId)?.has(id) ||
              !service.personalApprovalLive(approval, owner)
            )
              return yield* Effect.fail(new Error('e2ee_not_open'))
            yield* owner.bootstrap.deviceCredential(workspaceId)
          }),
        workspaceId,
        false
      )
      await this.appendWriterPrefix(workspaceId, cloud, () =>
        withDesktopE2eeAccount(
          (owner) =>
            owner.accountId === cloud.accountId &&
            owner.readers.get(workspaceId)?.has(id) &&
            this.personalApprovalLive(approval, owner)
              ? owner.host.prepareWriterPrefix(workspaceId)
              : Effect.fail(new Error('e2ee_account_mismatch')),
          workspaceId,
          false
        )
      )
      this.assertPersonalApproval(approval)
      const pending = await withDesktopE2eeAccount(
        (owner) =>
          owner.accountId === cloud.accountId &&
          owner.readers.get(workspaceId)?.has(id) &&
          this.personalApprovalLive(approval, owner)
            ? owner.host.preparePersonalAdmission(workspaceId, material.requestHex)
            : Effect.fail(new Error('e2ee_account_mismatch')),
        workspaceId,
        false
      )
      this.assertPersonalApproval(approval)
      let appendFailure: unknown
      try {
        const appended = await Effect.runPromise(cloud.client.appendRecord(pending))
        if (appended?.status === 'committed')
          this.retainInlineHistory(workspaceId, appended.historyPage)
      } catch (error) {
        appendFailure = error
      }
      this.assertPersonalApproval(approval)
      try {
        // Admission must be verified locally before publishing its invitation. Own-key
        // receive/repair and unrelated deliveries do not belong to this approval wait.
        await this.refresh(workspaceId, { keyMode: 'none' })
      } catch (error) {
        this.pairingFailure = error
      }
      this.assertPersonalApproval(approval)
      try {
        await withDesktopE2eeAccount(
          (owner) =>
            owner.accountId === cloud.accountId &&
            owner.readers.get(workspaceId)?.has(id) &&
            this.personalApprovalLive(approval, owner)
              ? owner.host.personalInvitation(workspaceId, pairingSessionId)
              : Effect.fail(new Error('e2ee_account_mismatch')),
          workspaceId,
          false
        )
      } catch (error) {
        this.pairingFailure = new AggregateError(
          [...(appendFailure === undefined ? [] : [appendFailure]), error],
          'e2ee_append_unconfirmed'
        )
        // Raw causes stay in main; the IPC decorator logs rejected Errors.
        // eslint-disable-next-line preserve-caught-error
        throw new Error('e2ee_append_unconfirmed')
      }
      this.assertPersonalApproval(approval)
      // Register before the publication await so reset/sign-out can fence this task;
      // a late publication result must never register a fresh delivery after reset.
      // The main-owned round is not awaited by approval, even if publication fails.
      await withDesktopE2eeAccount(
        (owner) =>
          Effect.sync(() => {
            if (!this.personalApprovalLive(approval, owner))
              throw new Error('e2ee_account_mismatch')
            this.trackKeyDelivery(cloud.accountId, workspaceId, pending.requestId, preview.deviceId)
          }),
        workspaceId,
        false
      )
      this.assertPersonalApproval(approval)
      return { admitted: true as const, invitationPublished: false }
    } finally {
      this.personalApprovals.delete(approval)
    }
  }
  private accountPairings = new Map<
    string,
    {
      hints: AccountPairingWorkspaceHint[]
      pairing: ReturnType<typeof makeDesktopAccountPairingHost>
    }
  >()
  /** One long-lived workflow per account: it keeps open requests' secrets in memory. */
  private async accountPairing(hints?: AccountPairingWorkspaceHint[]) {
    const cloud = await desktopE2eeCloudClient()
    let current = this.accountPairings.get(cloud.accountId)
    if (!current) {
      const path = desktopAccountPairingDatabase(cloud.accountId)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const holder: { hints: AccountPairingWorkspaceHint[] } = { hints: [] }
      const accountId = cloud.accountId
      current = Object.assign(holder, {
        pairing: makeDesktopAccountPairingHost({
          accountId,
          deviceName:
            formatE2eeDeviceLabel({
              name: hostname(),
              os: { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform as string],
              osVersion: process.getSystemVersion?.()
            }) ?? 'Lody desktop',
          db: openPairingDatabase(path),
          // Resolve the live client per call: a sign-out, switch or reset closes the
          // client this account had, and a cached one would fail every later call.
          cloud: liveAccountPairingCloud(accountId),
          withOwner: (workspaceId, work, create) =>
            withDesktopE2eeAccount((owner) => work(owner), workspaceId, create),
          run: (effect) => runDesktopE2eeOperation(accountId, effect),
          workspaces: () => holder.hints,
          localWorkspaceIds: () => {
            try {
              return readdirSync(join(dirname(path), 'identities'), { withFileTypes: true })
                .filter((entry) => entry.isDirectory() && /^[A-Za-z0-9_-]{1,128}$/.test(entry.name))
                .map((entry) => entry.name)
            } catch {
              return []
            }
          },
          // The same main-owned delivery as a member approval: distribute-only round,
          // per-device mailbox evidence, backoff retry and `memberKeyDeliveries` status.
          // The approval waits, bounded, on its first pass before publishing.
          prepareInlineDelivery: (workspaceId, requestId, device) =>
            this.keyDelivery.prepareInline(accountId, workspaceId, requestId, device),
          deliverKeys: (workspaceId, requestId, device) => {
            this.trackKeyDelivery(accountId, workspaceId, requestId, device)
            return this.keyDelivery.firstPass(accountId, workspaceId, requestId)
          }
        })
      })
      this.accountPairings.set(cloud.accountId, current)
    }
    if (hints) {
      const retained = new Map(current.hints.map((hint) => [hint.workspaceId, hint]))
      for (const hint of hints) {
        const previous = retained.get(hint.workspaceId)
        if (previous && previous.genesisHash !== hint.genesisHash)
          throw new Error('e2ee_pairing-tampered')
        if (!previous) retained.set(hint.workspaceId, { ...hint })
        else if (hint.membershipId && previous.membershipId !== hint.membershipId)
          retained.set(hint.workspaceId, { ...previous, membershipId: hint.membershipId })
      }
      current.hints = [...retained.values()]
    }
    return current.pairing
  }
  /** Only the typed refusals the UI explains leave main; causes stay here. */
  private async pairingCall<A>(work: () => Promise<A>): Promise<A> {
    try {
      return await work()
    } catch (error) {
      this.pairingFailure = error
      const code =
        error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined
      // Raw causes stay in main; the IPC decorator logs rejected Errors.
      if (code && E2EE_PAIRING_REFUSAL_CODES.has(code as never)) {
        // eslint-disable-next-line preserve-caught-error
        throw new Error(encodeE2eeIpcError({ kind: 'code', code }))
      }
      // eslint-disable-next-line preserve-caught-error
      throw new Error('e2ee_host_operation_failed')
    }
  }
  @IpcMethod()
  async requestAccountPairing(
    input: {
      pairingString?: string
      expiresAt?: number
      preserveExisting?: true
      workspaceId?: string
      primaryWorkspace?: { workspaceId: string; name: string; genesisHash: string }
    },
    workspaces: unknown
  ) {
    sender()
    const hints = pairingHints(workspaces)
    if (input?.pairingString !== undefined && typeof input.pairingString !== 'string')
      throw new Error('e2ee_invalid-input')
    if (input?.expiresAt !== undefined && !Number.isSafeInteger(input.expiresAt))
      throw new Error('e2ee_invalid-input')
    if (input?.preserveExisting !== undefined && input.preserveExisting !== true)
      throw new Error('e2ee_invalid-input')
    if (
      input?.workspaceId !== undefined &&
      (typeof input.workspaceId !== 'string' ||
        !hints.some((hint) => hint.workspaceId === input.workspaceId))
    )
      throw new Error('e2ee_invalid-input')
    if (
      input?.primaryWorkspace !== undefined &&
      (typeof input.primaryWorkspace !== 'object' ||
        input.primaryWorkspace === null ||
        typeof input.primaryWorkspace.workspaceId !== 'string' ||
        typeof input.primaryWorkspace.name !== 'string' ||
        typeof input.primaryWorkspace.genesisHash !== 'string')
    )
      throw new Error('e2ee_invalid-input')
    const pairing = await this.accountPairing(hints)
    return this.pairingCall(() =>
      Effect.runPromise(
        pairing.requestAccountPairing({
          ...(input?.pairingString === undefined ? {} : { pairingString: input.pairingString }),
          ...(input?.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
          ...(input?.preserveExisting ? { preserveExisting: true as const } : {}),
          ...(input?.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
          ...(input?.primaryWorkspace === undefined
            ? {}
            : { primaryWorkspace: input.primaryWorkspace })
        })
      )
    )
  }
  @IpcMethod()
  async accountPairingRequest(workspaces: unknown) {
    sender()
    const pairing = await this.accountPairing(pairingHints(workspaces))
    return this.pairingCall(() => Effect.runPromise(pairing.accountPairingRequest()))
  }
  @IpcMethod()
  async cancelAccountPairing(input?: { expectedLookupId: string }) {
    sender()
    if (input && !/^[0-9a-f]{32}$/.test(input.expectedLookupId))
      throw new Error('e2ee_invalid-input')
    const pairing = await this.accountPairing()
    return this.pairingCall(() => Effect.runPromise(pairing.cancelAccountPairing(input)))
  }
  @IpcMethod()
  async accountPairingCode() {
    sender()
    const pairing = await this.accountPairing()
    return this.pairingCall(() => Effect.runPromise(pairing.accountPairingCode()))
  }
  @IpcMethod()
  async inspectAccountPairing(pairingString: string, workspaces: unknown) {
    sender()
    if (typeof pairingString !== 'string') throw new Error('e2ee_invalid-input')
    const pairing = await this.accountPairing(pairingHints(workspaces))
    return this.pairingCall(() => Effect.runPromise(pairing.inspectAccountPairing(pairingString)))
  }
  @IpcMethod()
  async approveAccountPairing(
    input: { pairingString: string; requestId: string; workspaceIds: string[] },
    workspaces: unknown
  ) {
    sender()
    if (
      !input ||
      typeof input.pairingString !== 'string' ||
      typeof input.requestId !== 'string' ||
      !Array.isArray(input.workspaceIds) ||
      input.workspaceIds.length > 64 ||
      input.workspaceIds.some((id) => typeof id !== 'string')
    )
      throw new Error('e2ee_invalid-input')
    const pairing = await this.accountPairing(pairingHints(workspaces))
    return this.pairingCall(() =>
      Effect.runPromise(
        pairing.approveAccountPairing({
          pairingString: input.pairingString,
          requestId: input.requestId,
          workspaceIds: [...input.workspaceIds]
        })
      )
    )
  }
  @IpcMethod()
  async declineAccountPairing(
    input: { pairingString: string; requestId: string },
    workspaces: unknown
  ) {
    sender()
    if (!input || typeof input.pairingString !== 'string' || typeof input.requestId !== 'string')
      throw new Error('e2ee_invalid-input')
    const pairing = await this.accountPairing(pairingHints(workspaces))
    return this.pairingCall(() =>
      Effect.runPromise(
        pairing.declineAccountPairing({
          pairingString: input.pairingString,
          requestId: input.requestId
        })
      )
    )
  }
  @IpcMethod()
  async claimPersonalJoin(workspaceId: string, pairingSessionId: string) {
    sender()
    pairingSession(pairingSessionId)
    const cloud = await desktopE2eeCloudClient()
    const result = await Effect.runPromise(
      cloud.client.joinClaim({ workspaceId, pairingSessionId })
    )
    if (
      result.accountId !== cloud.accountId ||
      result.workspaceId !== workspaceId ||
      result.pairingSessionId !== pairingSessionId
    )
      throw new Error('e2ee_conflict')
    if (result.status === 'cancelled' || result.status === 'conflict') {
      await this.settlePersonalJoin(cloud.accountId, workspaceId, pairingSessionId, result.status)
      return { ready: false, status: result.status }
    }
    if (await this.foreignPersonalJoin(cloud.accountId, result)) {
      await this.settlePersonalJoin(cloud.accountId, workspaceId, pairingSessionId, 'conflict', {
        recipientOnly: true
      })
      return { ready: false, status: 'conflict' }
    }
    if (result.status !== 'admitted' && result.status !== 'published')
      return { ready: false, status: result.status }
    const pending = await withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === cloud.accountId
          ? owner.bootstrap.pendingPersonalJoin(workspaceId)
          : Effect.fail(new Error('e2ee_account_mismatch')),
      workspaceId,
      false
    )
    if (!pending) throw new Error('e2ee_missing-binding')
    const genesis = Result.getOrThrow(
      Bytes.genesisHash(Buffer.from(pending.offer.genesisHash, 'hex'))
    )
    const anchor: JoinAnchor =
      pending.offer.checkpointPosition !== undefined && pending.offer.checkpointHash !== undefined
        ? {
            kind: 'checkpoint',
            genesis,
            position: pending.offer.checkpointPosition,
            checkpointHash: Result.getOrThrow(
              Bytes.recordHash(Buffer.from(pending.offer.checkpointHash, 'hex'))
            )
          }
        : { kind: 'genesis', genesis }
    const joined = await Effect.runPromise(
      joinWorkspaceFromAnchor({ anchor }).pipe(
        Effect.provide(
          Layer.succeed(LedgerJoinSource, cloud.client.joinSource(workspaceId, genesis))
        ),
        Effect.mapError((error) => {
          const code = (error as { code?: unknown })?.code
          if (error instanceof PersonalHostError || typeof code === 'string')
            return new Error(`e2ee_${String(code)}`)
          return error
        })
      )
    )
    await withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === cloud.accountId
          ? owner.bootstrap.acceptPersonalCheckpoint(workspaceId, joined)
          : Effect.fail(new Error('e2ee_account_mismatch')),
      workspaceId,
      false
    )
    await this.open(workspaceId)
    try {
      try {
        await this.refresh(workspaceId, { keyMode: 'receive' })
      } catch (error) {
        this.pairingFailure = error
      }
      const status = await this.status(workspaceId)
      return { ready: status.hasCurrentKey, status: result.status }
    } finally {
      try {
        await this.close(workspaceId)
      } catch (error) {
        this.pairingFailure = error
      }
    }
  }
  @IpcMethod()
  async cancelPersonalJoin(workspaceId: string, pairingSessionId: string) {
    sender()
    pairingSession(pairingSessionId)
    const cloud = await desktopE2eeCloudClient()
    const result = await Effect.runPromise(
      cloud.client.joinCancel({ workspaceId, pairingSessionId })
    )
    const cleanupPending = await this.settlePersonalJoin(
      cloud.accountId,
      workspaceId,
      pairingSessionId,
      'cancelled'
    )
    // A confirmed cancellation remains successful even if archival needs retry.
    return { ...result, cleanupPending }
  }
  @IpcMethod()
  async refresh(workspaceId: string, options?: E2eeRefreshOptions) {
    return observeClientLossOperation('refresh', workspaceId, sender(), () =>
      this.refreshLedger(workspaceId, options)
    )
  }
  private async refreshLedger(workspaceId: string, options?: E2eeRefreshOptions) {
    const retainedInline = this.pendingInlineHistory.get(workspaceId)
    this.pendingInlineHistory.delete(workspaceId)
    if (
      options !== undefined &&
      (typeof options !== 'object' ||
        options === null ||
        (options.keyMode !== undefined && !REFRESH_KEY_MODES.has(options.keyMode)) ||
        (options.recipients !== undefined &&
          (!Array.isArray(options.recipients) ||
            options.recipients.length > 100 ||
            !options.recipients.every(
              (recipient) => typeof recipient === 'string' && /^[0-9a-f]{64}$/.test(recipient)
            ))))
    )
      throw new Error('e2ee_invalid-input')
    const keyMode = options?.keyMode ?? 'full'
    const id = sender()
    const access = await withDesktopE2eeAccount(
      (owner) =>
        Effect.gen(function* () {
          if (!owner.readers.get(workspaceId)?.has(id))
            return yield* refuseUnopened(owner, workspaceId)
          return {
            accountId: owner.accountId,
            credential: yield* owner.bootstrap.deviceCredential(workspaceId),
            status: yield* owner.host.status(workspaceId)
          }
        }),
      workspaceId,
      false
    )
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    let after = access.status.position ?? undefined
    let cursor: string | undefined
    let checkpoint: import('@lody/cloud-api').E2eeLedgerTip | undefined
    let useInline =
      retainedInline !== undefined &&
      retainedInline.workspaceId === workspaceId &&
      retainedInline.genesisHash === access.status.genesisHash &&
      (after !== undefined
        ? retainedInline.startIndex === access.status.length
        : access.status.length === 1 && retainedInline.startIndex <= 1) &&
      retainedInline.recordsHex.length > 0 &&
      retainedInline.checkpoint.length ===
        retainedInline.startIndex + retainedInline.recordsHex.length &&
      retainedInline.nextCursor === null
    do {
      const page = useInline
        ? ((useInline = false), retainedInline!)
        : await Effect.runPromise(
            cloud.client.history({
              workspaceId,
              ...(cursor ? { cursor, checkpoint } : after ? { after } : {})
            })
          ).catch(async (error) => {
            try {
              await Effect.runPromise(
                cloud.client.contentStreamsToken({ workspaceId, credential: access.credential })
              )
            } catch (checked) {
              if (accessLoss(checked)) {
                return this.removeLocalWorkspace(access, accessLoss(checked)!)
              }
            }
            throw error
          })
      checkpoint ??= page.checkpoint
      const ingest = await withDesktopE2eeAccount(
        (owner) =>
          owner.accountId === access.accountId && owner.readers.get(workspaceId)?.has(id)
            ? Effect.succeed(owner.host.ingestLedgerRecords(workspaceId, page))
            : Effect.fail(new Error('e2ee_not_open')),
        workspaceId,
        false
      )
      await runDesktopE2eeOperation(access.accountId, ingest)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    if (keyMode === 'none') return this.status(workspaceId)
    const work = await withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === access.accountId && owner.readers.get(workspaceId)?.has(id)
          ? Effect.succeed(
              owner.host.keyRound(
                workspaceId,
                (signal) =>
                  cloud.client.mailbox({ workspaceId, credential: access.credential }, signal),
                (signal) =>
                  cloud.client.staging({ workspaceId, credential: access.credential }, signal),
                (signal) => (request) => cloud.client.history(request, signal),
                keyMode,
                options?.recipients
              )
            )
          : Effect.fail(new Error('e2ee_not_open')),
      workspaceId,
      false
    )
    await runDesktopE2eeOperation(access.accountId, work)
    return this.status(workspaceId)
  }
  @IpcMethod()
  async beginRemoteMachinePairing(workspaceId: string) {
    return this.agentPairing.beginRemoteMachine(workspaceId, sender())
  }
  @IpcMethod()
  async inspectRemoteMachinePairing(workspaceId: string, pairingSessionId: string) {
    const id = sender()
    pairingSession(pairingSessionId)
    return this.agentPairing.inspectRemoteMachine(workspaceId, pairingSessionId, id)
  }
  @IpcMethod()
  async approveRemoteMachinePairing(
    workspaceId: string,
    pairingSessionId: string,
    summary: string
  ) {
    const id = sender()
    pairingSession(pairingSessionId)
    if (typeof summary !== 'string' || !/^[0-9a-f]{8}( [0-9a-f]{8}){7}$/.test(summary))
      throw new Error('e2ee_invalid-input')
    return this.agentPairing.approveRemoteMachine(workspaceId, pairingSessionId, summary, id)
  }
  @IpcMethod()
  async cancelRemoteMachinePairing(workspaceId: string, pairingSessionId: string) {
    const id = sender()
    pairingSession(pairingSessionId)
    return this.agentPairing.cancelRemoteMachine(workspaceId, pairingSessionId, id)
  }

  @IpcMethod()
  async prepareLocalAgent(workspaceId: string) {
    this.pairingFailure = undefined
    return this.agentPairing.prepareLocalAgent(workspaceId, sender())
  }
  @IpcMethod()
  async admitLocalAgent(workspaceId: string, pairingSessionId: string) {
    this.pairingFailure = undefined
    const id = sender()
    if (typeof pairingSessionId !== 'string' || !/^[0-9a-f]{32}$/.test(pairingSessionId))
      throw new Error('e2ee_invalid-input')
    return this.agentPairing.admitLocalAgent(workspaceId, pairingSessionId, id)
  }
  private async removeLocalWorkspace(
    access: {
      accountId: string
      credential: string
      status: import('@lody/platform').E2eeRuntimeStatus
    },
    reason: AccessLoss,
    retiring?: RemovalFence
  ): Promise<never> {
    const { workspaceId, genesisHash, signingPublicKey } = access.status
    // A removed workspace ends its key delivery; no later timer may reopen it.
    this.dropKeyDeliveryWorkspace(workspaceId, access.accountId)
    if (!signingPublicKey) throw new Error('e2ee_local_cleanup_pending')
    let cleanup: Effect.Effect<void, unknown> = Effect.void
    const hinted = new Set<number>()
    const writer = `personal:${signingPublicKey}`
    /** The other local identities this device's verified ledger judged, and those still current. */
    const judged = new Set<string>()
    const stillCurrent = new Set<string>()
    let finishWipe: (() => void) | undefined
    try {
      await withDesktopE2eeAccount(
        (owner) =>
          Effect.gen(function* () {
            if (owner.accountId !== access.accountId)
              return yield* Effect.fail(new Error('e2ee_account_mismatch'))
            const current = yield* owner.host.status(workspaceId)
            const credential = yield* owner.bootstrap.deviceCredential(workspaceId)
            if (
              current.genesisHash !== genesisHash ||
              current.signingPublicKey !== signingPublicKey ||
              credential !== access.credential
            )
              return yield* Effect.fail(new Error('e2ee_account_mismatch'))
            if (
              !(yield* owner.bootstrap.recordRemovedWorkspace({
                workspaceId,
                genesisHash,
                signingPublicKey,
                credential: access.credential,
                reason
              }))
            )
              return yield* Effect.fail(new Error('e2ee_account_mismatch'))
            if (reason === 'device_revoked')
              for (const other of yield* Effect.promise(() =>
                nativeLocalIdentityCandidates(workspaceId, writer)
              )) {
                judged.add(other.writer)
                if (yield* owner.host.keyDeliveryTarget(workspaceId, other.signingPublicKey))
                  stillCurrent.add(other.writer)
              }
            for (const reader of owner.readers.get(workspaceId)?.keys() ?? [])
              if (reader > 0) hinted.add(reader)
            return undefined
          }).pipe(
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit)) {
                finishWipe = beginNativeWorkspaceWipe(workspaceId)
                emitNativeAccessLost(workspaceId)
                return Effect.map(
                  owner.host.beginCloseWorkspace(workspaceId, { detachNative: false }),
                  (drain) => {
                    cleanup = drain
                  }
                )
              }
              if (!owner.readers.get(workspaceId)?.size) {
                return Effect.map(owner.host.beginCloseWorkspace(workspaceId), (drain) => {
                  cleanup = drain
                })
              }
              return Effect.void
            })
          ),
        workspaceId,
        false,
        retiring
      )
      await removeNativeWorkspace(workspaceId, reason, {
        writer,
        stillCurrent: async (others) =>
          others.some((other) => !judged.has(other) || stillCurrent.has(other))
      }).catch(() => this.cleanupDiagnostic('e2ee_cleanup_pending'))
      // Receipt is durable. Notify now; terminal erase may be indefinitely slow.
      for (const reader of hinted) {
        const window = readerWindows.get(reader)
        if (window && !window.isDestroyed()) {
          try {
            window.send(IPC_PUSH_CHANNELS.e2eeAccessLost, { workspaceId })
          } catch {
            this.cleanupDiagnostic('e2ee_cleanup_pending')
          }
        }
      }
    } finally {
      if (finishWipe) {
        const releaseWipe = finishWipe
        finishWipe = undefined
        try {
          detachNativeWorkspace(workspaceId)
        } finally {
          releaseWipe()
        }
      }
      await Effect.runPromise(cleanup)
    }
    const deleted = await cleanupRemovedDesktopWorkspace({
      accountId: access.accountId,
      workspaceId,
      reason
    }).catch((cause) => {
      this.pairingFailure = cause
      if (retiring) retiring.failure = cause
      if (getIpcServiceDeps().authService.getCachedSessionIdentity().userId !== access.accountId)
        throw new Error('e2ee_account_mismatch')
      // Receipt survives a busy process lease or interrupted cleanup; the next open of the
      // workspace, or preparing a new invitation to it, resumes the erase.
      return true
    })
    if (deleted) {
      throw new Error(`e2ee_${reason}`)
    }
    // A newer local incarnation superseded the old credential's late response.
    throw new Error('e2ee_account_mismatch')
  }
  @IpcMethod()
  async removeMember(workspaceId: string, membershipId: string) {
    if (typeof membershipId !== 'string' || !/^[0-9a-f]{32}$/.test(membershipId))
      throw new Error('e2ee_invalid-input')
    await this.manage(workspaceId, { type: 'removeMember', membershipId })
  }
  @IpcMethod()
  async setMemberRole(workspaceId: string, membershipId: string, role: 'admin' | 'member') {
    if (
      typeof membershipId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(membershipId) ||
      (role !== 'admin' && role !== 'member')
    )
      throw new Error('e2ee_invalid-input')
    await this.manage(workspaceId, { type: 'setRole', membershipId, role })
  }
  /** Owner-only: hands ownership to an existing member; this owner becomes an admin. */
  @IpcMethod()
  async transferOwnership(workspaceId: string, membershipId: string) {
    if (typeof membershipId !== 'string' || !/^[0-9a-f]{32}$/.test(membershipId))
      throw new Error('e2ee_invalid-input')
    await this.manage(workspaceId, { type: 'transferOwner', membershipId })
  }
  @IpcMethod()
  async contentStreamsToken(workspaceId: string, rejectedToken?: string, rpcOnly?: true) {
    const id = sender()
    return observeClientLossOperation('token', workspaceId, id, () =>
      this.contentStreamsTokenFor(id, workspaceId, rejectedToken, rpcOnly)
    )
  }
  private async contentStreamsTokenFor(
    id: number,
    workspaceId: string,
    rejectedToken?: string,
    rpcOnly?: true
  ) {
    const access = await withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? Effect.gen(function* () {
              return {
                accountId: owner.accountId,
                credential: yield* owner.bootstrap.deviceCredential(workspaceId),
                status: yield* owner.host.status(workspaceId)
              }
            })
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    const result = await Effect.runPromise(
      cloud.client.contentStreamsToken({
        workspaceId,
        credential: access.credential,
        ...(rejectedToken ? { rejectedToken } : {}),
        ...(rpcOnly ? { rpcOnly } : {})
      })
    ).catch((error) => {
      if (accessLoss(error)) return this.removeLocalWorkspace(access, accessLoss(error)!)
      throw error
    })
    if (getIpcServiceDeps().authService.getCachedSessionIdentity().userId !== access.accountId)
      throw new Error('e2ee_account_mismatch')
    return result
  }
  @IpcMethod()
  async contentStreamGcToken(workspaceId: string, rejectedToken?: string) {
    const id = sender()
    return observeClientLossOperation('token', workspaceId, id, () =>
      this.contentStreamGcTokenFor(id, workspaceId, rejectedToken)
    )
  }
  private async contentStreamGcTokenFor(id: number, workspaceId: string, rejectedToken?: string) {
    if (
      rejectedToken !== undefined &&
      (typeof rejectedToken !== 'string' || rejectedToken.length > 16384)
    )
      throw new Error('e2ee_invalid-input')
    const access = await withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? Effect.gen(function* () {
              return {
                accountId: owner.accountId,
                credential: yield* owner.bootstrap.deviceCredential(workspaceId),
                status: yield* owner.host.status(workspaceId)
              }
            })
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
    const cloud = await desktopE2eeCloudClient()
    if (cloud.accountId !== access.accountId) throw new Error('e2ee_account_mismatch')
    const result = await Effect.runPromise(
      cloud.client.contentStreamGcToken({
        workspaceId,
        credential: access.credential,
        ...(rejectedToken ? { rejectedToken } : {})
      })
    ).catch((error) => {
      if (accessLoss(error)) return this.removeLocalWorkspace(access, accessLoss(error)!)
      if (error instanceof E2eeStreamGcError) {
        throw new Error(error.code)
      }
      throw error
    })
    if (getIpcServiceDeps().authService.getCachedSessionIdentity().userId !== access.accountId)
      throw new Error('e2ee_account_mismatch')
    return result
  }
  @IpcMethod()
  async seal(workspaceId: string, input: Parameters<E2eeWorkspaceRuntime['seal']>[1]) {
    const id = sender()
    return observeClientLossOperation('seal', workspaceId, id, () =>
      withDesktopE2eeAccount(
        (owner) =>
          owner.readers.get(workspaceId)?.has(id)
            ? owner.host.seal(workspaceId, input)
            : refuseUnopened(owner, workspaceId),
        workspaceId,
        false
      )
    )
  }
  /** Sign a schedule declaration this window is writing; the host derives the digest. */
  @IpcMethod()
  async signScheduleDeclaration(
    workspaceId: string,
    document: Pick<import('@lody/shared').ScheduleDocument, 'definition' | 'prompt' | 'message'>,
    manualRunKey?: string
  ) {
    const id = sender()
    return observeClientLossOperation('seal', workspaceId, id, () =>
      withDesktopE2eeAccount(
        (owner) =>
          owner.readers.get(workspaceId)?.has(id)
            ? owner.host.signScheduleDeclaration(workspaceId, document, manualRunKey)
            : refuseUnopened(owner, workspaceId),
        workspaceId,
        false
      )
    )
  }
  /** Sign a permission response this window is writing; the host derives the digest. */
  @IpcMethod()
  async signPermissionResponse(
    workspaceId: string,
    input: Parameters<NonNullable<E2eeWorkspaceRuntime['signPermissionResponse']>>[1]
  ) {
    const id = sender()
    return observeClientLossOperation('seal', workspaceId, id, () =>
      withDesktopE2eeAccount(
        (owner) =>
          owner.readers.get(workspaceId)?.has(id)
            ? owner.host.signPermissionResponse(workspaceId, input)
            : refuseUnopened(owner, workspaceId),
        workspaceId,
        false
      )
    )
  }
  @IpcMethod()
  async openContent(
    workspaceId: string,
    input: Parameters<E2eeWorkspaceRuntime['openContent']>[1]
  ) {
    const id = sender()
    return observeClientLossOperation('read', workspaceId, id, () =>
      withDesktopE2eeAccount(
        (owner) =>
          owner.readers.get(workspaceId)?.has(id)
            ? owner.host.openContent(workspaceId, input)
            : refuseUnopened(owner, workspaceId),
        workspaceId,
        false
      )
    )
  }
  /** Passive process-bound evidence; no reader open, cloud access or cache renewal. */
  @IpcMethod()
  async inspectCachedState(workspaceId: string, machineId: string) {
    if (!sharingId.safeParse(workspaceId).success || !sharingId.safeParse(machineId).success)
      throw new Error('e2ee_invalid-input')
    sender()
    const accountId = getIpcServiceDeps().authService.getCachedSessionIdentity().userId
    if (!accountId) throw new Error('e2ee_account_unavailable')
    return inspectDesktopE2eeCachedState(accountId, workspaceId, machineId)
  }
  @IpcMethod()
  async readMachineSharing(workspaceId: string, machineId: string) {
    if (!sharingId.safeParse(workspaceId).success || !sharingId.safeParse(machineId).success)
      throw new Error('e2ee_invalid-input')
    const id = sender()
    const cloud = await desktopE2eeCloudClient()
    const access = await withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === cloud.accountId && owner.readers.get(workspaceId)?.has(id)
          ? Effect.succeed({
              accountId: owner.accountId,
              work: owner.host.readMachineSharing(
                workspaceId,
                machineId,
                cloud.client.machineSharing(),
                (request) => cloud.client.history(request)
              )
            })
          : Effect.fail(new Error('e2ee_not_open')),
      workspaceId,
      false
    )
    return runDesktopE2eeOperation(access.accountId, access.work)
  }
  @IpcMethod()
  async updateMachineSharing(
    workspaceId: string,
    machineId: string,
    generation: string,
    requestId: string,
    change: import('@lody/platform').E2eeMachineSharingChange
  ) {
    const parsed = sharingChangeSchema.safeParse(change)
    if (
      !sharingId.safeParse(workspaceId).success ||
      !sharingId.safeParse(machineId).success ||
      !sharingGeneration.safeParse(generation).success ||
      !sharingRequestId.safeParse(requestId).success ||
      !parsed.success
    )
      throw new Error('e2ee_invalid-input')
    const id = sender()
    const cloud = await desktopE2eeCloudClient()
    const access = await withDesktopE2eeAccount(
      (owner) =>
        owner.accountId === cloud.accountId && owner.readers.get(workspaceId)?.has(id)
          ? Effect.succeed({
              accountId: owner.accountId,
              work: owner.host.updateMachineSharing(
                workspaceId,
                machineId,
                generation,
                requestId,
                parsed.data,
                cloud.client.machineSharing(),
                (request) => cloud.client.history(request)
              )
            })
          : Effect.fail(new Error('e2ee_not_open')),
      workspaceId,
      false
    )
    return runDesktopE2eeOperation(access.accountId, access.work)
  }
  @IpcMethod()
  async prepareFeatureRpc(
    workspaceId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput
  ) {
    const id = sender()
    return withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? owner.host.prepareFeatureRpc(workspaceId, input)
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
  }
  @IpcMethod()
  async acceptFeatureRpcResponse(
    workspaceId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput,
    frame: string
  ) {
    const id = sender()
    return withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? owner.host.acceptFeatureRpcResponse(workspaceId, input, frame)
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
  }
  @IpcMethod()
  async signForkClaimResolution(
    workspaceId: string,
    input: {
      readonly targetMachineDeviceIdHex: string
      readonly conflictSignerDeviceIdHex: string
      readonly conflictPosition: number
      readonly localHeadHex: string
      readonly claimedHeadHex: string
      readonly requestIdHex?: string
    }
  ) {
    const id = sender()
    return withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? owner.host.signForkClaimResolution(workspaceId, input)
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
  }
  /** Whether an iroh connection to the machine is live; starts one when not.
   * Only route resolution runs under the account lock; the check runs after it. */
  @IpcMethod()
  async irohReady(workspaceId: string, targetMachineId: string) {
    const route = await irohRoute(sender(), workspaceId, targetMachineId)
    return route ? route.ready() : false
  }
  /** Selected path only; route resolution retains the caller's reader checks. */
  @IpcMethod()
  async irohPath(workspaceId: string, targetMachineId: string) {
    const route = await irohRoute(sender(), workspaceId, targetMachineId, true)
    return route ? route.path() : ('none' as const)
  }
  /** Carries one prepared `{id, frame}` envelope; returns reply frames for the
   * renderer to verify with the existing accept methods. Never prepares or signs.
   * The network wait runs after the account lock is released. */
  @IpcMethod()
  async irohCall(
    workspaceId: string,
    targetMachineId: string,
    envelope: { id: string; frame: string },
    timeoutMs: number
  ) {
    const input = irohCallSchema.parse({ workspaceId, targetMachineId, envelope, timeoutMs })
    // A busy account lock answers "use Streams" at once instead of holding the
    // caller's original back for its whole call budget.
    let budget: ReturnType<typeof setTimeout> | undefined
    const route = await Promise.race([
      irohRoute(sender(), input.workspaceId, input.targetMachineId),
      new Promise<undefined>((resolve) => {
        budget = setTimeout(() => resolve(undefined), IROH_ROUTE_BUDGET_MS)
      })
    ]).finally(() => clearTimeout(budget))
    if (!route) throw new Error('iroh_unavailable')
    return route.call(input.envelope, input.timeoutMs)
  }
  @IpcMethod()
  async prepareDispatch(
    workspaceId: string,
    targetMachineId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput
  ) {
    const id = sender()
    const window = readerWindows.get(id)!
    const lifetime = readerLifetimes.get(window)
    return observeClientLossOperation('prepareDispatch', workspaceId, id, async () => {
      const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
      const scope = this.memberScope(workspaceId)
      const cloud = await desktopE2eeCloudClient()
      const readerTokens = this.dispatchReaderTokens
      let cleanup: Effect.Effect<void, unknown> = Effect.void
      const access = await (async () => {
        try {
          return await scope(
            (owner) =>
              owner.accountId === cloud.accountId
                ? Effect.gen(function* () {
                    // Cleanup erases the binding but keeps this receipt; refuse with it.
                    if (yield* owner.bootstrap.removedReason(workspaceId))
                      return yield* refuseUnopened(owner, workspaceId)
                    const credential = yield* owner.bootstrap.deviceCredential(workspaceId)
                    const status = yield* owner.host.status(workspaceId)
                    // A renderer may already have closed after learning ledger loss.
                    // Keep dispatch denied, but let its retained credential confirm why.
                    const work = owner.readers.get(workspaceId)?.has(id)
                      ? owner.host.prepareDispatch(
                          workspaceId,
                          targetMachineId,
                          input,
                          cloud.client.machineSharing(),
                          (request) => cloud.client.history(request)
                        )
                      : refuseUnopened(owner, workspaceId)
                    const readers = owner.readers.get(workspaceId)
                    let tokens = readers && readerTokens.get(readers)
                    if (readers && !tokens) {
                      tokens = new WeakMap()
                      readerTokens.set(readers, tokens)
                    }
                    const readerToken = tokens?.get(window) ?? {}
                    if (readers?.has(id)) tokens!.set(window, readerToken)
                    return {
                      readers,
                      hadReader: readers?.has(id) === true,
                      fenceLoss: (reason: AccessLoss) =>
                        owner.fenceLoss(workspaceId, reason, identity.generation),
                      readerToken,
                      accountId: owner.accountId,
                      credential,
                      status,
                      work
                    }
                  }).pipe(
                    // Status can open a host even if a later read fails. Capture its
                    // exact drain under the lock; always await it outside the lock.
                    Effect.onExit(() =>
                      owner.readers.get(workspaceId)?.size
                        ? Effect.void
                        : Effect.map(owner.host.beginCloseWorkspace(workspaceId), (drain) => {
                            cleanup = drain
                          })
                    )
                  )
                : Effect.fail(new Error('e2ee_not_open')),
            false
          )
        } finally {
          await Effect.runPromise(cleanup)
        }
      })()
      // Preparation is local, so it cannot see a removal or revocation by itself. Like
      // management, ask the server with this device's credential; only its exact answer
      // is loss. Any other check failure establishes nothing and changes no outcome.
      // The check runs beside the local work: the renderer's fast path has a deadline.
      let confirmedLoss: AccessLoss | undefined
      const lossReply = Promise.withResolvers<never>()
      lossReply.promise.catch(() => undefined)
      const refuseLoss = (reason: AccessLoss) => {
        if (confirmedLoss) return new Error(`e2ee_${confirmedLoss}`)
        try {
          const fence = access.fenceLoss(reason)
          confirmedLoss = reason
          this.retainDispatchCleanup(access, reason, fence)
          const error = new Error(`e2ee_${reason}`)
          lossReply.reject(error)
          return error
        } catch (lifecycle) {
          lossReply.reject(lifecycle)
          throw lifecycle
        }
      }
      const confirmed = (async () => {
        try {
          await Effect.runPromise(
            cloud.client.contentStreamsToken({ workspaceId, credential: access.credential })
          )
        } catch (checked) {
          const loss = accessLoss(checked)
          if (loss) {
            // Refusal is a verdict, not the cleanup's completion receipt.
            throw refuseLoss(loss)
          }
        }
      })()
      confirmed.catch(() => undefined)
      // Only the waiter expires. The credential request keeps its original 30s
      // network bound and still records a definitive late loss under the old binding.
      // 50ms leaves 150ms of the renderer's 200ms deadline for local native work,
      // binding rechecks and IPC. Slow confirmation must not force every healthy
      // send into durable fallback; genuinely slow local work still has the late path.
      const confirmation = runDesktopE2eeOperation(
        access.accountId,
        Effect.raceFirst(
          Effect.promise(() =>
            confirmed.then(
              () => undefined,
              (error: unknown) => error
            )
          ),
          Effect.as(Effect.sleep('50 millis'), undefined)
        )
      ).then((error) => {
        if (error !== undefined) throw error
      })
      confirmation.catch(() => undefined)
      const waitForConfirmation = async () => {
        await confirmation
        if (confirmedLoss) throw new Error(`e2ee_${confirmedLoss}`)
      }
      const local = runDesktopE2eeOperation(access.accountId, access.work).catch(async (error) => {
        if (accessLoss(error)) throw refuseLoss(accessLoss(error)!)
        if (!(error instanceof Error && definitiveDispatchRefusals.has(error.message))) {
          // A readerless operation is already refused and can never return a
          // frame. Diagnose its retained credential through the existing bounded
          // request, instead of mistaking the fast-send budget for a verdict.
          // Live-reader sends retain the 50ms budget; this holds no account lock.
          if (!access.hadReader) await confirmed
          else await waitForConfirmation()
        }
        throw error
      })
      // Observe raw local work even if exact loss wins; its native owner drains it.
      local.catch(() => undefined)
      const prepared = await Promise.race([local, lossReply.promise])
      // A definitive confirmation refuses; uncertainty alone does not cancel local work.
      await waitForConfirmation()
      // Network uncertainty is not cancellation. Revalidate the originating owner,
      // auth generation, reader incarnation and exact credential before handing out bytes.
      const handoff = scope(
        (owner) =>
          Effect.gen(function* () {
            if (yield* owner.bootstrap.removedReason(workspaceId))
              return yield* refuseUnopened(owner, workspaceId)
            if (
              window.isDestroyed() ||
              readerLifetimes.get(window) !== lifetime ||
              owner.readers.get(workspaceId) !== access.readers ||
              !access.readers?.has(id) ||
              readerTokens.get(access.readers)?.get(window) !== access.readerToken
            )
              return yield* Effect.fail(new Error('e2ee_closed'))
            const credential = yield* owner.bootstrap.deviceCredential(workspaceId)
            const status = yield* owner.host.status(workspaceId)
            const latest = getIpcServiceDeps().authService.getCachedSessionIdentity()
            if (latest.userId !== identity.userId || latest.generation !== identity.generation)
              return yield* Effect.fail(new Error('e2ee_account_mismatch'))
            if (
              window.isDestroyed() ||
              readerLifetimes.get(window) !== lifetime ||
              owner.readers.get(workspaceId) !== access.readers ||
              !access.readers?.has(id) ||
              readerTokens.get(access.readers)?.get(window) !== access.readerToken ||
              credential !== access.credential ||
              status.genesisHash !== access.status.genesisHash ||
              status.signingPublicKey !== access.status.signingPublicKey
            )
              return yield* Effect.fail(new Error('e2ee_closed'))
            // A late verdict can arrive during these binding reads. Never await
            // its cleanup under the account lock, but do not hand out the frame.
            if (confirmedLoss)
              return yield* Effect.fail(
                confirmedLoss === 'member_removed'
                  ? new E2eeMemberRemovedError()
                  : new E2eeDeviceRevokedError()
              )
            return prepared
          }),
        false
      )
      // The read keeps its native owner even when a verdict refuses its waiter.
      handoff.catch(() => undefined)
      return Promise.race([handoff, lossReply.promise])
    })
  }
  @IpcMethod()
  async acceptDispatchResponse(
    workspaceId: string,
    targetMachineId: string,
    input: import('@lody/shared/e2ee-rpc').E2eeDispatchInput,
    frameHex: string
  ) {
    const id = sender()
    return observeClientLossOperation('dispatchResponse', workspaceId, id, () =>
      withDesktopE2eeAccount(
        (owner) =>
          owner.readers.get(workspaceId)?.has(id)
            ? owner.host.acceptDispatchResponse(workspaceId, targetMachineId, input, frameHex)
            : refuseUnopened(owner, workspaceId),
        workspaceId,
        false
      )
    )
  }
  @IpcMethod()
  async resetLocalAgent(input: { workspaceId: string; resetId: string; confirm: true }) {
    const id = sender()
    if (
      !input ||
      input.confirm !== true ||
      !/^[a-f0-9-]{36}$/.test(input.resetId) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(input.workspaceId)
    )
      throw new Error('e2ee_invalid-input')
    await this.agentPairing.resetLocalAgentIdentity(input, id)
  }
  @IpcMethod()
  async resetIdentity(input: {
    workspaceId?: string
    resetId: string
    confirm: true
    expectedAccountId?: string
  }) {
    sender()
    if (
      !input ||
      input.confirm !== true ||
      !/^[a-f0-9-]{36}$/.test(input.resetId) ||
      (input.workspaceId !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(input.workspaceId)) ||
      (input.expectedAccountId !== undefined &&
        (typeof input.expectedAccountId !== 'string' ||
          input.expectedAccountId.trim().length === 0 ||
          input.expectedAccountId.length > 256))
    )
      throw new Error('e2ee_invalid-input')
    const { userId: accountId } = getIpcServiceDeps().authService.getCachedSessionIdentity()
    if (!accountId) throw new Error('e2ee_account_unavailable')
    if (input.expectedAccountId !== undefined && input.expectedAccountId.trim() !== accountId) {
      throw new Error('e2ee_account_mismatch')
    }
    // A reset identity cannot deliver; its pending deliveries end and never reopen it.
    this.dropKeyDeliveryWorkspace(input.workspaceId, accountId)
    if (input.workspaceId === undefined) this.keyDeliveryStore.close()
    return resetDesktopE2eeIdentity({ workspaceId: input.workspaceId, resetId: input.resetId })
  }
  @IpcMethod()
  async prepareCreation(payload: DesktopE2eeCreationIntent) {
    sender()
    validateDesktopE2eeCreationIntent(payload)
    const input = { ...payload }
    return prepareDesktopE2eeCreation(input)
  }
  @IpcMethod()
  async recordCreated(input: Parameters<E2eeWorkspaceRuntime['recordCreated']>[0]) {
    sender()
    const captured = { ...input }
    return recordDesktopE2eeCreated(captured)
  }
  @IpcMethod()
  async open(
    workspaceId: string,
    observed?: Parameters<E2eeWorkspaceRuntime['open']>[1],
    expectedAccountId?: string
  ) {
    const id = sender()
    const opened = await observeClientLossOperation('open', workspaceId, id, () =>
      this.openFor(id, workspaceId, observed, expectedAccountId)
    )
    void this.prewarmMachineSharing(workspaceId, id)
    this.openKeyRound.start(workspaceId, opened)
    return opened
  }
  /** Warm other members' machine-sharing grants after a reader opens, so its first
   * dispatch skips the cold policy read. Background only: never awaited by the open,
   * never reported, and it runs outside the account lock. */
  private async prewarmMachineSharing(workspaceId: string, id: number) {
    try {
      const cloud = await desktopE2eeCloudClient()
      const access = await withDesktopE2eeAccount(
        (owner) =>
          owner.accountId === cloud.accountId && owner.readers.get(workspaceId)?.has(id)
            ? Effect.succeed({
                accountId: owner.accountId,
                work: owner.host.prewarmMachineSharing(
                  workspaceId,
                  cloud.client.machineSharing(),
                  (request) => cloud.client.history(request)
                )
              })
            : Effect.succeed(undefined),
        workspaceId,
        false
      )
      if (access) await runDesktopE2eeOperation(access.accountId, access.work)
    } catch {
      /* Best effort: a cold dispatch still authorizes on demand. */
    }
  }
  private async openFor(
    id: number,
    workspaceId: string,
    observed?: Parameters<E2eeWorkspaceRuntime['open']>[1],
    expectedAccountId?: string
  ) {
    const identity =
      expectedAccountId === undefined
        ? undefined
        : getIpcServiceDeps().authService.getCachedSessionIdentity()
    if (expectedAccountId !== undefined && identity?.userId !== expectedAccountId)
      throw new Error('e2ee_account_mismatch')
    const window = readerWindows.get(id)
    const epoch = window ? (senderEpochs.get(window) ?? 1) : 1
    let accountId: string | undefined
    let proofIdentity: typeof identity
    const openLocal = (proof?: readonly E2eeWorkspaceHistoryPage[]) =>
      openWithDrain((drained) =>
        withDesktopE2eeAccount(
          (owner) =>
            Effect.gen(
              function* (this: E2eeIpc) {
                if (accountId !== undefined && owner.accountId !== accountId)
                  return yield* Effect.fail(new Error('e2ee_account_mismatch'))
                if (proofIdentity) {
                  const current = getIpcServiceDeps().authService.getCachedSessionIdentity()
                  if (
                    current.userId !== proofIdentity.userId ||
                    current.generation !== proofIdentity.generation
                  )
                    return yield* Effect.fail(new Error('e2ee_account_mismatch'))
                }
                accountId = owner.accountId
                if (!drained) {
                  const closing = yield* owner.host.pendingClose(workspaceId)
                  if (closing) return { kind: 'closing', closing } as const
                }
                if (window && (window.isDestroyed() || (senderEpochs.get(window) ?? 1) !== epoch))
                  return yield* Effect.fail(new Error('e2ee_closed'))
                const status = yield* owner.host.open(workspaceId, observed, proof)
                const latest =
                  expectedAccountId === undefined && !proofIdentity
                    ? undefined
                    : getIpcServiceDeps().authService.getCachedSessionIdentity()
                if (
                  expectedAccountId !== undefined &&
                  (latest?.userId !== expectedAccountId ||
                    latest?.generation !== identity?.generation)
                )
                  return yield* Effect.fail(new Error('e2ee_account_mismatch'))
                if (
                  proofIdentity &&
                  (latest?.userId !== proofIdentity.userId ||
                    latest?.generation !== proofIdentity.generation)
                )
                  return yield* Effect.fail(new Error('e2ee_account_mismatch'))
                if (window && (window.isDestroyed() || (senderEpochs.get(window) ?? 1) !== epoch)) {
                  const drain = yield* detachWorkspaceIfEmpty(owner, workspaceId)
                  return { kind: 'aborted', drain } as const
                }
                if (typeof owner.readers.acquire === 'function') {
                  owner.readers.acquire(workspaceId, id, epoch)
                } else {
                  const readers = owner.readers.get(workspaceId) ?? new Map<number, number>()
                  readers.set(id, (readers.get(id) ?? 0) + 1)
                  owner.readers.set(workspaceId, readers)
                }
                return {
                  kind: 'done',
                  value:
                    expectedAccountId === undefined
                      ? status
                      : { ...status, readerOwner: this.readerOwner(owner) }
                } as const
              }.bind(this)
            ),
          workspaceId,
          false
        )
      )
    // Only a missing pre-snapshot proof requests history. A known conflict never retries.
    // Network work stays outside the native account lock and grants no reader on failure.
    return openLocal()
      .catch(async (error) => {
        if (!(error instanceof Error) || error.message !== 'e2ee_snapshot-history-required')
          throw error
        const auth = getIpcServiceDeps().authService
        const before = auth.getCachedSessionIdentity()
        proofIdentity = before
        const cloud = await desktopE2eeCloudClient()
        if (cloud.accountId !== accountId || before.userId !== accountId)
          throw new Error('e2ee_account_mismatch')
        const proof = await this.permissionHistory(workspaceId, cloud)
        const after = auth.getCachedSessionIdentity()
        if (after.userId !== before.userId || after.generation !== before.generation)
          throw new Error('e2ee_account_mismatch')
        return openLocal(proof)
      })
      .catch(async (error) => {
        if (!isAccessLossMessage(error) || !accountId) throw error
        await cleanupRemovedDesktopWorkspace({
          accountId,
          workspaceId,
          reason: (error as Error).message.slice(5) as AccessLoss
        }).catch((cause) => {
          this.pairingFailure = cause
          if (getIpcServiceDeps().authService.getCachedSessionIdentity().userId !== accountId)
            throw new Error('e2ee_account_mismatch')
        })
        throw error
      })
  }
  @IpcMethod()
  async close(workspaceId: string, expectedAccountId?: string, readerOwner?: string) {
    const id = sender()
    return observeClientLossOperation('close', workspaceId, id, () =>
      this.closeFor(id, workspaceId, expectedAccountId, readerOwner)
    )
  }
  private async closeFor(
    id: number,
    workspaceId: string,
    expectedAccountId?: string,
    readerOwner?: string
  ) {
    if (
      expectedAccountId !== undefined &&
      getIpcServiceDeps().authService.getCachedSessionIdentity().userId !== expectedAccountId
    )
      return
    const readerTokens = this.dispatchReaderTokens
    const window = readerWindows.get(id)
    const ownsReader = (owner: object) =>
      readerOwner === undefined || this.readerOwner(owner) === readerOwner
    const cleanup = await withDesktopE2eeAccount(
      (owner) =>
        Effect.gen(function* () {
          if (expectedAccountId !== undefined && owner.accountId !== expectedAccountId)
            return Effect.void
          if (!ownsReader(owner)) return Effect.void
          const readers = owner.readers.get(workspaceId)
          if (typeof owner.readers.release === 'function') {
            const { removedSender, empty } = owner.readers.release(workspaceId, id)
            if (removedSender && readers && window) readerTokens.get(readers)?.delete(window)
            if (empty) {
              detachNativeWorkspace(workspaceId)
              return yield* owner.host.beginCloseWorkspace(workspaceId)
            }
            if (removedSender) emitNativeSenderWorkspaceClosed(id, workspaceId)
            return Effect.void
          }
          const count = readers?.get(id) ?? 0
          if (count > 1) readers!.set(id, count - 1)
          else {
            readers?.delete(id)
            if (readers && window) readerTokens.get(readers)?.delete(window)
          }
          if (readers?.size === 0) {
            detachNativeWorkspace(workspaceId)
            const drain = yield* owner.host.beginCloseWorkspace(workspaceId)
            owner.readers.delete(workspaceId)
            return drain
          }
          if (count === 1) emitNativeSenderWorkspaceClosed(id, workspaceId)
          return Effect.void
        }),
      workspaceId,
      false
    )
    await Effect.runPromise(cleanup).catch(() => {
      throw new Error(
        'e2ee_restart-required: Restart Lody to finish releasing encrypted resources.'
      )
    })
  }
  /** Account-bound local identity read; never grants renderer status/content access. */
  @IpcMethod()
  async readIdentity(input: { accountId: string; workspaceId: string }) {
    sender()
    if (!input || typeof input.accountId !== 'string' || typeof input.workspaceId !== 'string')
      throw new Error('e2ee_invalid-input')
    const { accountId, workspaceId } = input
    const captured = await this.readCold(accountId, workspaceId, (host) =>
      Effect.map(host.open(workspaceId), (status) => ({
        workspaceId: status.workspaceId,
        genesisHash: status.genesisHash
      }))
    )
    await Effect.runPromise(captured.cleanup).catch(() => {
      throw new Error('e2ee_cleanup_failed')
    })
    return captured.value
  }
  /** One local read of a workspace no window needs to have open. The caller drains `cleanup`. */
  private readCold<A>(
    accountId: string,
    workspaceId: string,
    read: (host: Owner['host']) => Effect.Effect<A, unknown>
  ) {
    return openWithDrain((drained) =>
      withDesktopE2eeAccount(
        (owner) =>
          Effect.gen(function* () {
            if (owner.accountId !== accountId)
              return yield* Effect.fail(new Error('e2ee_account_mismatch'))
            if (!drained) {
              const closing = yield* owner.host.pendingClose(workspaceId)
              if (closing) return { kind: 'closing' as const, closing }
            }
            const value = yield* read(owner.host)
            // The account lock protects this temporary read. Existing window readers
            // keep their host; otherwise detach here and drain outside that lock.
            const cleanup = yield* detachWorkspaceIfEmpty(owner, workspaceId)
            return { kind: 'done' as const, value: { value, cleanup } }
          }),
        workspaceId,
        false
      )
    )
  }
  @IpcMethod()
  async managementState(workspaceId: string) {
    const id = sender()
    return withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? owner.host.managementState(workspaceId)
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
  }
  private async manage(
    workspaceId: string,
    command: import('../../services/e2ee-management.mjs').DesktopE2eeManagementCommand
  ) {
    const id = sender()
    const cloud = await desktopE2eeCloudClient()
    const access = await withDesktopE2eeAccount(
      (owner) =>
        Effect.gen(function* () {
          if (owner.accountId !== cloud.accountId || !owner.readers.get(workspaceId)?.has(id))
            return yield* Effect.fail(new Error('e2ee_not_open'))
          const credential = yield* owner.bootstrap.deviceCredential(workspaceId)
          return {
            accountId: owner.accountId,
            credential,
            status: yield* owner.host.status(workspaceId),
            work: owner.host.manage(workspaceId, command, (signal, feed) => ({
              log: cloud.client.ledgerLog(workspaceId, signal, feed),
              staging: (round) => cloud.client.staging({ workspaceId, credential }, signal, round),
              history: (request) => cloud.client.history(request, signal),
              mailbox: () => cloud.client.mailbox({ workspaceId, credential }, signal)
            }))
          }
        }),
      workspaceId,
      false
    )
    const result = await runDesktopE2eeOperation(access.accountId, access.work).catch(
      async (error) => {
        this.pairingFailure = error
        // Native work has settled. Credential diagnosis and terminal cleanup may
        // now re-enter the account coordinator without waiting on their own owner.
        try {
          await Effect.runPromise(
            cloud.client.contentStreamsToken({ workspaceId, credential: access.credential })
          )
        } catch (checked) {
          if (accessLoss(checked)) return this.removeLocalWorkspace(access, accessLoss(checked)!)
        }
        throw error
      }
    )
    if (result === 'Conflict')
      throw new Error(
        command.type === 'removeMember' ||
          command.type === 'setRole' ||
          command.type === 'transferOwner'
          ? 'e2ee_member_management_conflict'
          : 'e2ee_management_conflict'
      )
    // Distribute newly published epochs (including finished pending rotations) best-effort; publication already committed.
    const published =
      EPOCH_PUBLISHING_COMMANDS.has(command.type) ||
      (await peekDesktopE2eeReader(workspaceId, id, (owner) => owner.host.status(workspaceId)).then(
        (after) => after.epoch > access.status.epoch,
        () => false
      ))
    if (published)
      await this.refreshLedger(workspaceId, { keyMode: 'distribute' }).catch((error) => {
        console.warn('[e2ee] post-rotation key distribution failed', error)
      })
  }
  @IpcMethod()
  async updateKeys(workspaceId: string) {
    await this.manage(workspaceId, { type: 'rotate' })
  }
  @IpcMethod()
  async revokeDevice(
    workspaceId: string,
    signingPublicKey: string,
    confirmation?: { confirmedRecoveryOnly: true }
  ) {
    if (typeof signingPublicKey !== 'string' || !/^[0-9a-f]{64}$/.test(signingPublicKey))
      throw new Error('e2ee_invalid-input')
    await this.manage(workspaceId, {
      type: 'revoke',
      target: signingPublicKey,
      confirmedRecoveryOnly: confirmation?.confirmedRecoveryOnly === true
    })
  }
  /** Revoke another device of this member and publish the next key in one signed
   * record (tag 12); `signingPublicKey` names the device's transport key. */
  @IpcMethod()
  async revokeDeviceAndRotate(workspaceId: string, signingPublicKey: string) {
    if (typeof signingPublicKey !== 'string' || !/^[0-9a-f]{64}$/.test(signingPublicKey))
      throw new Error('e2ee_invalid-input')
    await this.manage(workspaceId, { type: 'revokeAndRotate', target: signingPublicKey })
  }
  /** The workspace's durable `upgrade-required` halt position, or null. One local pin read
   * for this window's open reader: no account turn, host queue, custody or state export. */
  @IpcMethod()
  async upgradeHalt(workspaceId: string): Promise<number | null> {
    return peekDesktopE2eeReader(workspaceId, sender(), (owner) =>
      owner.host.upgradeHalt(workspaceId)
    )
  }
  @IpcMethod()
  async status(workspaceId: string) {
    const id = sender()
    return withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? owner.host.status(workspaceId)
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
  }
  @IpcMethod()
  async ingestLedgerRecords(
    workspaceId: string,
    page: Parameters<E2eeWorkspaceRuntime['ingestLedgerRecords']>[1]
  ) {
    const id = sender()
    const captured = await withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? Effect.succeed({
              accountId: owner.accountId,
              work: owner.host.ingestLedgerRecords(workspaceId, page)
            })
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
    return runDesktopE2eeOperation(captured.accountId, captured.work)
  }
  @IpcMethod()
  async ledgerView(workspaceId: string) {
    const id = sender()
    return withDesktopE2eeAccount(
      (owner) =>
        owner.readers.get(workspaceId)?.has(id)
          ? owner.host.ledgerView(workspaceId)
          : refuseUnopened(owner, workspaceId),
      workspaceId,
      false
    )
  }
  private recoveryQueue: Promise<unknown> = Promise.resolve()
  /** Gate, serialize and account-fence one recovery-vault operation. Network and
   * file work run outside the account lock; only reason codes leave main. */
  private async recoveryOperation<A>(
    work: (input: {
      accountId: string
      store: RecoveryVaultStore['Service']
      journalPath: string
      client: Awaited<ReturnType<typeof desktopE2eeCloudClient>>['client']
      exists: Effect.Effect<boolean, unknown>
      replacement: RecoveryVaultReplacement
      accountWorkspaces: Effect.Effect<
        readonly {
          readonly id: string
          readonly name: string
          readonly genesisHash: string
        }[],
        unknown
      >
    }) => Effect.Effect<A, unknown>
  ): Promise<A> {
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const auth = getIpcServiceDeps().authService
    const requested = auth.getCachedSessionIdentity()
    const run = this.recoveryQueue.then(async () => {
      if (auth.getCachedSessionIdentity().generation !== requested.generation)
        throw new Error('e2ee_account_mismatch')
      const { accountId, client } = await desktopE2eeCloudClient()
      if (
        auth.getCachedSessionIdentity().generation !== requested.generation ||
        (requested.userId !== null && requested.userId !== accountId)
      )
        throw new Error('e2ee_account_mismatch')
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const history = yield* recoveryHistoryBatcher(client)
            return yield* work({
              accountId,
              store: client.recoveryVault(),
              journalPath: desktopE2eeRecoveryJournalPath(accountId),
              client: {
                ...client,
                history: (request, signal) =>
                  signal ? client.history(request, signal) : history(request)
              },
              exists: client.hasRecoveryVault(),
              replacement: client.recoveryVaultReplacement(),
              accountWorkspaces: client.recoveryVaultAccountWorkspaces()
            })
          })
        )
      ).catch((error) => {
        throw recoveryVaultFailure(error)
      })
      const latest = auth.getCachedSessionIdentity()
      if (latest.userId !== accountId || latest.generation !== requested.generation)
        throw new Error('e2ee_account_mismatch')
      return result
    })
    this.recoveryQueue = run.catch(() => undefined)
    return run
  }
  /** Create the account recovery vault with a passkey, a password, or a saved recovery file.
   * Secret material never reaches the renderer beyond a user-typed password input. */
  @IpcMethod()
  async createRecoveryVault(input?: {
    method?: RecoveryUnlockMethod
    password?: string
    label?: string
    allowOtherDevice?: true
    /** Passkey only: also back up this workspace with the vault just opened, so the
     * person sees two passkey prompts (register, then the PRF assertion) instead of three. */
    backupWorkspaceId?: string
  }) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    if (await this.recoveryOperation(({ exists }) => exists))
      throw new Error('e2ee_recovery_exists')
    const method = input?.method ?? 'file'
    const locator = recoveryVaultLocator(import.meta.env.VITE_SITE_URL)
    if (method === 'passkey') {
      const label = passkeyLabel(
        input?.label ??
          defaultPasskeyLabel({
            platform: process.platform,
            systemVersion: process.getSystemVersion()
          })
      )
      const port = this.passkeyPort(input?.allowOtherDevice === true ? 'standard' : 'preferLocal')
      const backupWorkspaceId = input?.backupWorkspaceId
      if (
        backupWorkspaceId !== undefined &&
        (typeof backupWorkspaceId !== 'string' ||
          backupWorkspaceId.length === 0 ||
          backupWorkspaceId.length > 128)
      )
        throw new Error('e2ee_recovery_invalid-input')
      if (backupWorkspaceId === undefined) {
        const created = await this.recoveryOperation(({ store, journalPath, exists }) =>
          createAccountRecoveryVaultWithPasskey({
            store,
            journalPath,
            exists,
            locator,
            port,
            label
          })
        )
        return { outcome: 'created' as const, vaultId: created.vaultId }
      }
      let vaultId: string | undefined
      const results = await this.recoveryOperation(
        ({ accountId, client, store, journalPath, exists, accountWorkspaces }) =>
          this.recoverySetupTargets(
            accountId,
            client,
            // The passkey vault is still created when the workspace list cannot be read;
            // This workspace then stays unbacked and the section offers it again.
            Effect.catch(accountWorkspaces, () => Effect.succeed([])),
            new Set([backupWorkspaceId]),
            (targets) =>
              Effect.map(
                createAccountRecoveryVaultWithPasskey({
                  store,
                  journalPath,
                  exists,
                  locator,
                  port,
                  label,
                  targets
                }),
                (created) => {
                  vaultId = created.vaultId
                  return created.results ?? []
                }
              )
          )
      )
      if (vaultId === undefined) throw new Error('e2ee_recovery_failed')
      return {
        outcome: 'created' as const,
        vaultId,
        backup: { outcome: 'settled' as const, results }
      }
    }
    if (method === 'password') {
      if (typeof input?.password !== 'string') throw new Error('e2ee_recovery_invalid-input')
      const password = input.password
      const created = await this.recoveryOperation(({ store, journalPath, exists }) =>
        createAccountRecoveryVaultWithPassword({
          store,
          journalPath,
          exists,
          locator,
          password
        })
      )
      return { outcome: 'created' as const, vaultId: created.vaultId }
    }
    if (method !== 'file') throw new Error('e2ee_recovery_invalid-input')
    const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
    const options = {
      defaultPath: 'lody-recovery.lodyrecovery',
      filters: [
        { name: translateAppText('desktop.fileFilter.recoveryFile'), extensions: ['lodyrecovery'] }
      ]
    }
    const target = owner
      ? await dialog.showSaveDialog(owner, options)
      : await dialog.showSaveDialog(options)
    if (target.canceled || !target.filePath) return { outcome: 'cancelled' as const }
    const path = target.filePath
    const created = await this.recoveryOperation(({ store, journalPath, exists }) =>
      createAccountRecoveryVault({
        store,
        journalPath,
        exists,
        locator,
        persist: (file) =>
          Effect.tryPromise(async () => {
            await saveRecoveryFile(path, file)
            return new Uint8Array(await readFile(path))
          })
      })
    )
    return { outcome: 'created' as const, vaultId: created.vaultId }
  }
  /** Save and upload an offline recovery file for an existing passkey- or password-unlocked vault. */
  @IpcMethod()
  async saveRecoveryVaultFile(
    method: RecoveryUnlockMethod = 'passkey',
    unlockOptions?: RecoveryUnlockOptions
  ) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    if (method === 'password' && typeof unlockOptions?.password !== 'string')
      throw new Error('e2ee_recovery_invalid-input')
    if (method !== 'file' && method !== 'passkey' && method !== 'password')
      throw new Error('e2ee_recovery_invalid-input')
    recoveryVaultLocator(import.meta.env.VITE_SITE_URL)
    const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
    const dialogOptions = {
      defaultPath: 'lody-recovery.lodyrecovery',
      filters: [
        { name: translateAppText('desktop.fileFilter.recoveryFile'), extensions: ['lodyrecovery'] }
      ]
    }
    const target = owner
      ? await dialog.showSaveDialog(owner, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (target.canceled || !target.filePath) return { outcome: 'cancelled' as const }
    const path = target.filePath
    const unlock = await this.recoveryUnlock(method, unlockOptions)
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      const saved = await this.recoveryOperation(({ store, journalPath, replacement }) =>
        saveAccountRecoveryFile({
          store,
          journalPath,
          replacement,
          unlock: this.bindRecoveryUnlock(unlock, replacement),
          persist: (file) =>
            Effect.tryPromise(async () => {
              await saveRecoveryFile(path, file)
              return new Uint8Array(await readFile(path))
            })
        })
      )
      return { outcome: 'saved' as const, vaultId: saved.vaultId }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** Set or rotate the account vault's Argon2id password wrap. */
  @IpcMethod()
  async setRecoveryPassword(input: {
    password: string
    method?: RecoveryUnlockMethod
    currentPassword?: string
  }) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    if (typeof input?.password !== 'string') throw new Error('e2ee_recovery_invalid-input')
    const method = input.method ?? 'file'
    const unlock = await this.recoveryUnlock(method, { password: input.currentPassword })
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      await this.recoveryOperation(({ store, journalPath, replacement }) =>
        setRecoveryPassword({
          store,
          journalPath,
          replacement,
          unlock: this.bindRecoveryUnlock(unlock, replacement),
          password: input.password
        })
      )
      return { outcome: 'updated' as const }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** Remove the account vault's password wrap once another unlock method is configured. */
  @IpcMethod()
  async removeRecoveryPassword(
    method: RecoveryUnlockMethod = 'passkey',
    options?: RecoveryUnlockOptions
  ) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const unlock = await this.recoveryUnlock(method, options)
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      const { removed, pending } = await this.recoveryOperation(
        ({ store, journalPath, replacement }) =>
          removeRecoveryPassword({
            store,
            journalPath,
            replacement,
            unlock: this.bindRecoveryUnlock(unlock, replacement)
          })
      )
      return { outcome: removed ? ('removed' as const) : ('incomplete' as const), pending }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** Recent account security events, for the security settings list. */
  @IpcMethod()
  async recentAccountSecurityEvents() {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    try {
      const { client } = await desktopE2eeCloudClient()
      return await Effect.runPromise(recentAccountSecurityEvents(client.accountSecurityEvents()))
    } catch (error) {
      throw recoveryVaultFailure(error)
    }
  }
  private pendingRecoveryPlan?: {
    readonly generation: number
    readonly queued: Promise<unknown>
    readonly plan: ReturnType<E2eeIpc['readRecoveryPlan']>
  }
  /** What replacing the recovery vault would cover from this device, plus active methods. Callers
   * share only an unfinished read of the same login with no recovery operation queued after it. */
  @IpcMethod()
  async recoveryReplacementPlan() {
    sender()
    const { generation } = getIpcServiceDeps().authService.getCachedSessionIdentity()
    const shared = this.pendingRecoveryPlan
    if (shared?.generation === generation && shared.queued === this.recoveryQueue)
      return shared.plan
    const plan = this.readRecoveryPlan()
    const pending = { generation, queued: this.recoveryQueue, plan }
    this.pendingRecoveryPlan = pending
    try {
      return await plan
    } finally {
      if (this.pendingRecoveryPlan === pending) this.pendingRecoveryPlan = undefined
    }
  }
  private readRecoveryPlan() {
    return this.recoveryOperation(
      ({ accountId, store, journalPath, replacement, accountWorkspaces }) =>
        recoveryReplacementPlan({
          store,
          journalPath,
          replacement,
          accountWorkspaces,
          hasIdentity: (workspaceId) =>
            Effect.tryPromise(() => desktopE2eeHasWorkspaceIdentity(accountId, workspaceId)),
          ledgerDevices: (workspaceId) =>
            Effect.gen({ self: this }, function* () {
              const { value, cleanup } = yield* Effect.tryPromise(() =>
                this.readCold(accountId, workspaceId, (host) => host.managementState(workspaceId))
              )
              yield* Effect.ignore(cleanup)
              return value.devices
            })
        })
    )
  }
  /** Save a new file and reserve its vault. The current vault keeps working. */
  @IpcMethod()
  async beginRecoveryReplacement() {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const locator = recoveryVaultLocator(import.meta.env.VITE_SITE_URL)
    const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
    const options = {
      defaultPath: 'lody-recovery.lodyrecovery',
      filters: [
        { name: translateAppText('desktop.fileFilter.recoveryFile'), extensions: ['lodyrecovery'] }
      ]
    }
    const target = owner
      ? await dialog.showSaveDialog(owner, options)
      : await dialog.showSaveDialog(options)
    if (target.canceled || !target.filePath) return { outcome: 'cancelled' as const }
    const path = target.filePath
    const begun = await this.recoveryOperation(({ store, journalPath, replacement }) =>
      beginAccountVaultReplacement({
        store,
        journalPath,
        replacement,
        locator,
        persist: (file) =>
          Effect.tryPromise(async () => {
            await saveRecoveryFile(path, file)
            return new Uint8Array(await readFile(path))
          })
      })
    )
    return { outcome: 'begun' as const, vaultId: begun.vaultId }
  }
  private passkeyPort(registration: 'standard' | 'preferLocal' = 'standard') {
    const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
    return desktopPasskeyPort({
      preferLocalRegistration: registration === 'preferLocal',
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      window: () => {
        if (!owner) throw new Error('e2ee_recovery_failed')
        return owner.getNativeWindowHandle()
      }
    })
  }
  /** Build each wanted workspace's recovery targets and run `setup` over them. A workspace
   * whose target cannot be built is reported as failed, never fatal to the rest. */
  private recoverySetupTargets<E, R, SE, SR>(
    accountId: string,
    client: Awaited<ReturnType<typeof desktopE2eeCloudClient>>['client'],
    accountWorkspaces: Effect.Effect<
      readonly { readonly id: string; readonly name: string }[],
      E,
      R
    >,
    wanted: ReadonlySet<string>,
    setup: (
      targets: RecoveryWorkspaceTarget[]
    ) => Effect.Effect<
      readonly { workspaceId: string; outcome: string; recoverable: boolean }[],
      SE,
      SR
    >
  ) {
    return Effect.flatMap(accountWorkspaces, (rows) =>
      Effect.flatMap(
        Effect.forEach(
          rows.filter((row) => wanted.has(row.id)),
          (row) =>
            Effect.map(
              Effect.exit(Effect.tryPromise(() => this.recoveryTargets(accountId, client, [row]))),
              (exit) => ({ row, targets: Exit.isSuccess(exit) ? exit.value : null })
            )
        ),
        (built) =>
          Effect.map(setup(built.flatMap((entry) => entry.targets ?? [])), (settled) => [
            ...settled,
            ...built
              .filter((entry) => entry.targets === null)
              .map((entry) => ({
                workspaceId: entry.row.id,
                outcome: 'Failed' as const,
                recoverable: false
              }))
          ])
      )
    )
  }
  /** How the user chose to open the vault, or null when they cancel the file dialog. */
  private async recoveryUnlock(
    method: RecoveryUnlockMethod,
    options?: RecoveryUnlockOptions
  ): Promise<RecoveryUnlock | null> {
    const locator = recoveryVaultLocator(import.meta.env.VITE_SITE_URL)
    if (method === 'passkey') return { passkey: this.passkeyPort(), locator }
    if (method === 'password') {
      if (typeof options?.password !== 'string') throw new Error('e2ee_recovery_invalid-input')
      return { password: options.password, locator }
    }
    if (method !== 'file') throw new Error('e2ee_recovery_invalid-input')
    const file = await this.chooseRecoveryFile()
    return file ? { file, locator } : null
  }
  private bindRecoveryUnlock(
    unlock: RecoveryUnlock,
    replacement: Pick<RecoveryVaultReplacement, 'state'>
  ): RecoveryUnlock {
    return 'password' in unlock && !unlock.replacement ? { ...unlock, replacement } : unlock
  }
  /** Ask for a recovery file and read it, or null when the user cancels. */
  private async chooseRecoveryFile() {
    const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
    const options = {
      properties: ['openFile' as const],
      filters: recoveryOpenFileFilters()
    }
    const chosen = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options)
    const path = chosen.filePaths[0]
    return chosen.canceled || !path ? null : this.readRecoveryFile(path)
  }
  /** Read a chosen recovery file, bounded before any parsing. */
  private async readRecoveryFile(path: string) {
    return readRecoveryFile(path)
  }
  /** This device's recovery targets: the workspaces it holds an identity for. */
  private async recoveryTargets(
    accountId: string,
    client: Awaited<ReturnType<typeof desktopE2eeCloudClient>>['client'],
    workspaces: readonly { readonly id: string; readonly name: string }[],
    skipAccessLoss = false,
    skipUnreadable = false
  ) {
    const targets: RecoveryWorkspaceTarget[] = []
    for (const { id, name } of workspaces) {
      let held: boolean
      try {
        held = await desktopE2eeHasWorkspaceIdentity(accountId, id)
      } catch (error) {
        if (skipUnreadable) continue
        throw error
      }
      if (!held) continue
      let opened: { host: Owner['host']; credential: string }
      try {
        opened = await withDesktopE2eeAccount(
          (owner) =>
            Effect.map(owner.bootstrap.deviceCredential(id), (credential) => ({
              host: owner.host,
              credential
            })),
          id,
          false
        )
      } catch (error) {
        if (skipAccessLoss && accessLoss(error) !== null) continue
        throw error
      }
      const { host, credential } = opened
      targets.push({
        id,
        name,
        append: (request) => client.appendRecord(request),
        refresh: () => host.refreshWorkspaceLedger(id, (request) => client.history(request)),
        mailbox: (recovery) => client.mailbox({ workspaceId: id, credential: recovery }),
        deliver: () =>
          Effect.asVoid(
            host.keyRound(
              id,
              (signal) => client.mailbox({ workspaceId: id, credential }, signal),
              (signal) => client.staging({ workspaceId: id, credential }, signal),
              (signal) => (request) => client.history(request, signal)
            )
          ),
        owner: (ports) => host.workspaceRecovery(id, ports),
        abandonOwner: (ports) => host.workspaceRecoveryAbandon(id, ports)
      })
    }
    return targets
  }
  /** One-step whole-vault replacement with a new password, passkey or recovery file. */
  @IpcMethod()
  async replaceRecoveryVault(input: {
    readonly method: RecoveryUnlockMethod
    readonly compromised: boolean
    readonly password?: string
    readonly label?: string
  }) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const compromised = input?.compromised === true
    const method = input?.method
    const locator = recoveryVaultLocator(import.meta.env.VITE_SITE_URL)
    let create: VaultReplacementCreate
    if (method === 'password') {
      if (typeof input?.password !== 'string') throw new Error('e2ee_recovery_invalid-input')
      create = { method: 'password', password: input.password }
    } else if (method === 'passkey') {
      const label = passkeyLabel(
        input?.label ??
          defaultPasskeyLabel({
            platform: process.platform,
            systemVersion: process.getSystemVersion()
          })
      )
      create = { method: 'passkey', port: this.passkeyPort(), label }
    } else if (method === 'file') {
      const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
      const options = {
        defaultPath: 'lody-recovery.lodyrecovery',
        filters: [
          {
            name: translateAppText('desktop.fileFilter.recoveryFile'),
            extensions: ['lodyrecovery']
          }
        ]
      }
      const target = owner
        ? await dialog.showSaveDialog(owner, options)
        : await dialog.showSaveDialog(options)
      if (target.canceled || !target.filePath) return { outcome: 'cancelled' as const }
      const path = target.filePath
      create = {
        method: 'file',
        persist: (file) =>
          Effect.tryPromise(async () => {
            await saveRecoveryFile(path, file)
            return new Uint8Array(await readFile(path))
          })
      }
    } else {
      throw new Error('e2ee_recovery_invalid-input')
    }
    return this.recoveryOperation(
      ({ accountId, client, store, journalPath, replacement, accountWorkspaces }) =>
        Effect.flatMap(accountWorkspaces, (rows) =>
          Effect.flatMap(
            Effect.tryPromise(() => this.recoveryTargets(accountId, client, rows, true)),
            (workspaces) =>
              replaceAccountRecoveryVault({
                store,
                journalPath,
                replacement,
                workspaces,
                create,
                locator,
                compromised
              })
          )
        )
    )
  }
  /** From the new file, passkey or password, prove every workspace, revoke old Rs and retire
   * the old vault. A suspected leak revokes first. Secrets never reach the renderer. */
  @IpcMethod()
  async continueRecoveryReplacement(input: {
    readonly compromised: boolean
    readonly method?: RecoveryUnlockMethod
    readonly options?: RecoveryUnlockOptions
  }) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const compromised = input?.compromised === true
    const method: RecoveryUnlockMethod = input?.method ?? 'file'
    const locator = recoveryVaultLocator(import.meta.env.VITE_SITE_URL)
    let unlock: VaultReplacementUnlock
    let fileToWipe: Uint8Array | undefined
    if (method === 'passkey') {
      unlock = { method: 'passkey', port: this.passkeyPort() }
    } else if (method === 'password') {
      if (typeof input?.options?.password !== 'string')
        throw new Error('e2ee_recovery_invalid-input')
      unlock = { method: 'password', password: input.options.password }
    } else if (method === 'file') {
      const file = await this.chooseRecoveryFile()
      if (!file) return { outcome: 'cancelled' as const }
      fileToWipe = file
      unlock = { method: 'file', file }
    } else {
      throw new Error('e2ee_recovery_invalid-input')
    }
    try {
      return await this.recoveryOperation(
        ({ accountId, client, store, journalPath, replacement, accountWorkspaces }) =>
          Effect.flatMap(accountWorkspaces, (rows) =>
            Effect.flatMap(
              Effect.tryPromise(() => this.recoveryTargets(accountId, client, rows, true)),
              (workspaces) =>
                continueAccountVaultReplacement({
                  store,
                  journalPath,
                  replacement,
                  workspaces,
                  unlock,
                  locator,
                  compromised
                })
            )
          )
      )
    } finally {
      fileToWipe?.fill(0)
    }
  }
  /** Set up recovery for one workspace from the account's recovery vault. */
  @IpcMethod()
  async setupWorkspaceRecovery(
    workspaceId: string,
    method: RecoveryUnlockMethod = 'file',
    options?: RecoveryUnlockOptions
  ) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const unlock = await this.recoveryUnlock(method, options)
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      return await this.recoveryOperation(
        ({ accountId, client, store, journalPath, replacement, accountWorkspaces }) =>
          Effect.flatMap(accountWorkspaces, (rows) =>
            Effect.flatMap(
              Effect.promise(() =>
                this.recoveryTargets(
                  accountId,
                  client,
                  rows.filter((row) => row.id === workspaceId)
                )
              ),
              ([target]) =>
                target
                  ? setupWorkspaceRecovery({
                      store,
                      journalPath,
                      replacement,
                      target,
                      unlock: this.bindRecoveryUnlock(unlock, replacement)
                    })
                  : Effect.fail({ code: 'missing' })
            )
          )
      )
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** Set up recovery for several workspaces after one file, passkey or password unlock.
   * Each workspace settles on its own; one that fails is reported and the rest continue. */
  @IpcMethod()
  async setupRecoveryForWorkspaces(
    workspaceIds: readonly string[],
    method: RecoveryUnlockMethod = 'file',
    options?: RecoveryUnlockOptions
  ) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    if (
      !Array.isArray(workspaceIds) ||
      workspaceIds.length === 0 ||
      workspaceIds.length > 256 ||
      workspaceIds.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)
    )
      throw new Error('e2ee_recovery_invalid-input')
    const wanted = new Set(workspaceIds)
    const unlock = await this.recoveryUnlock(method, options)
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      const results = await this.recoveryOperation(
        ({ accountId, client, store, journalPath, replacement, accountWorkspaces }) =>
          this.recoverySetupTargets(accountId, client, accountWorkspaces, wanted, (targets) =>
            setupWorkspacesRecovery({
              store,
              journalPath,
              replacement,
              unlock: this.bindRecoveryUnlock(unlock, replacement),
              targets
            })
          )
      )
      return { outcome: 'settled' as const, results }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** List the vault's passkeys, opening it with the file, a passkey or a password. */
  @IpcMethod()
  async listRecoveryPasskeys(
    method: RecoveryUnlockMethod = 'file',
    options?: RecoveryUnlockOptions
  ) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const unlock = await this.recoveryUnlock(method, options)
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      const state = await this.recoveryOperation(({ store, journalPath, replacement }) =>
        listRecoveryPasskeys({
          store,
          journalPath,
          unlock: this.bindRecoveryUnlock(unlock, replacement)
        })
      )
      return { outcome: 'listed' as const, ...state }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** Remove one passkey. Removing changes the index, so V must open again. */
  @IpcMethod()
  async removeRecoveryPasskey(
    entryId: string,
    method: RecoveryUnlockMethod = 'file',
    options?: RecoveryUnlockOptions
  ) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    if (typeof entryId !== 'string' || !/^[0-9a-f]{64}$/.test(entryId))
      throw new Error('e2ee_recovery_invalid-input')
    const unlock = await this.recoveryUnlock(method, options)
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      const { removed, ...state } = await this.recoveryOperation(
        ({ store, journalPath, replacement }) =>
          removeRecoveryPasskey({
            store,
            journalPath,
            unlock: this.bindRecoveryUnlock(unlock, replacement),
            entryId
          })
      )
      return { outcome: removed ? ('removed' as const) : ('incomplete' as const), ...state }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** A readable default passkey name for this device. */
  @IpcMethod()
  async recoveryPasskeyDefaultLabel() {
    sender()
    return defaultPasskeyLabel({
      platform: process.platform,
      systemVersion: process.getSystemVersion()
    })
  }
  /** Whether this device can attempt a passkey ceremony. */
  @IpcMethod()
  async recoveryPasskeyAvailable() {
    sender()
    return recoveryVaultEnabled() && this.passkeyPort().available()
  }
  /** Add a passkey, unlocking V with an existing file, passkey or password. */
  @IpcMethod()
  async addRecoveryPasskey(
    label: string,
    method: RecoveryUnlockMethod = 'file',
    options?: RecoveryUnlockOptions
  ) {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const name = passkeyLabel(label)
    const unlock = await this.recoveryUnlock(method, options)
    if (!unlock) return { outcome: 'cancelled' as const }
    const port = this.passkeyPort()
    try {
      const added = await this.recoveryOperation(({ store, journalPath, replacement }) =>
        enrollRecoveryPasskey({
          store,
          journalPath,
          unlock: this.bindRecoveryUnlock(unlock, replacement),
          port,
          label: name
        })
      )
      return { outcome: 'added' as const, passkeys: added.passkeys }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** Restore every workspace a file, passkey or password covers onto this device. */
  @IpcMethod()
  async restoreFromRecoveryFile(
    method: RecoveryUnlockMethod = 'file',
    options?: RecoveryUnlockOptions,
    operationId?: string
  ) {
    sender()
    if (
      operationId !== undefined &&
      (typeof operationId !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(operationId))
    )
      throw new Error('e2ee_recovery_invalid-input')
    const window = getIpcContext().event.sender
    const lifetime = readerLifetimes.get(window)
    const identity = getIpcServiceDeps().authService.getCachedSessionIdentity()
    const onResult = (
      result: import('@lody/e2ee-client/recovery-restore').VaultWorkspaceRestoreResult
    ) =>
      Effect.sync(() => {
        const latest = getIpcServiceDeps().authService.getCachedSessionIdentity()
        if (
          !operationId ||
          window.isDestroyed() ||
          readerLifetimes.get(window) !== lifetime ||
          latest.userId !== identity.userId ||
          latest.generation !== identity.generation
        )
          return
        // Renderer observation cannot fail or roll back an adopted workspace.
        try {
          window.send('e2ee.recoveryProgress', { operationId, result })
        } catch {
          /* document closed */
        }
      })
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const unlock = await this.recoveryUnlock(method, options)
    if (!unlock) return { outcome: 'cancelled' as const }
    try {
      const results = await this.recoveryOperation(
        ({ accountId, client, store, journalPath, replacement, accountWorkspaces }) =>
          Effect.flatMap(
            Effect.flatMap(accountWorkspaces, (rows) =>
              Effect.forEach(rows, (row) =>
                Effect.map(
                  // An identity that cannot be read right now (a removal still erasing, a busy
                  // lease) is unknown: nothing is restored over it, it is reported as failed
                  // for retry, and the other workspaces still restore.
                  Effect.catch(
                    Effect.tryPromise(() => desktopE2eeHasWorkspaceIdentity(accountId, row.id)),
                    () => Effect.succeed('unknown' as const)
                  ),
                  (has) => ({ ...row, has })
                )
              )
            ),
            (rows) =>
              restoreAccountWorkspaces({
                store,
                journalPath,
                onResult,
                unlock: this.bindRecoveryUnlock(unlock, replacement),
                workspaces: rows.map((row) => {
                  const withRecoveryOwner = scopedRecoveryOwner<Owner>({
                    expectedAccountId: accountId,
                    expectedGeneration: identity.generation,
                    currentIdentity: () =>
                      getIpcServiceDeps().authService.getCachedSessionIdentity(),
                    withAccount: (use) =>
                      Effect.tryPromise(() => withDesktopE2eeAccount(use, row.id))
                  })
                  return recoveryRestoreTarget<E2eeWorkspaceHistoryPage>({
                    ...row,
                    hasIdentity: () => row.has,
                    append: (request) => client.appendRecord(request),
                    history: (next) => client.history({ workspaceId: row.id, ...next }),
                    mailbox: (credential) => client.mailbox({ workspaceId: row.id, credential }),
                    stagedGroup: (credential, key) =>
                      client.staging({ workspaceId: row.id, credential }).readGroup(key),
                    identity: (pin) =>
                      withRecoveryOwner((owner) => owner.bootstrap.recoveryIdentity(pin)),
                    adopt: (join) =>
                      adoptRecoveredWorkspace({
                        workspaceId: row.id,
                        genesisHash: row.genesisHash,
                        expectedAccountId: accountId,
                        expectedGeneration: identity.generation,
                        join,
                        withOwner: (use) =>
                          withRecoveryOwner((owner) =>
                            use({
                              accountId: owner.accountId,
                              generation: owner.generation,
                              bootstrap: owner.bootstrap,
                              host: owner.host
                            })
                          )
                      })
                  })
                })
              })
          )
      )
      return { outcome: 'restored' as const, results }
    } finally {
      if ('file' in unlock) unlock.file.fill(0)
    }
  }
  /** Give up an unfinished replacement. Needs no file: this device's journal
   * names each new R. */
  @IpcMethod()
  async abandonRecoveryReplacement() {
    sender()
    return this.recoveryOperation(
      ({ accountId, client, store, journalPath, replacement, accountWorkspaces }) =>
        Effect.flatMap(accountWorkspaces, (rows) =>
          Effect.flatMap(
            Effect.tryPromise(() => this.recoveryTargets(accountId, client, rows, true, true)),
            (workspaces) =>
              abandonAccountVaultReplacement({ store, journalPath, replacement, workspaces })
          )
        )
    )
  }
  /** Open a vault from a chosen recovery file and authenticate its
   * index. This checks the file; it neither restores a workspace nor admits a device. */
  @IpcMethod()
  async inspectRecoveryFile() {
    sender()
    if (!recoveryVaultEnabled()) throw new Error('e2ee_recovery_disabled')
    const locator = recoveryVaultLocator(import.meta.env.VITE_SITE_URL)
    const owner = BrowserWindow.fromWebContents(getIpcContext().event.sender)
    const options = {
      properties: ['openFile' as const],
      filters: recoveryOpenFileFilters()
    }
    const chosen = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options)
    const path = chosen.filePaths[0]
    if (chosen.canceled || !path) return { outcome: 'cancelled' as const }
    const file = await this.readRecoveryFile(path)
    try {
      const inspected = await this.recoveryOperation(({ store, journalPath }) =>
        inspectRecoveryFile({ store, journalPath, file, locator })
      )
      return { outcome: 'opened' as const, ...inspected }
    } finally {
      file.fill(0)
    }
  }
}

let disposeE2eePowerLifecycle: (() => void) | undefined

/** Registers E2EE wake recovery once at IPC service registration; replaces any prior binding. */
export function installE2eePowerLifecycle(service: E2eeIpc): () => void {
  disposeE2eePowerLifecycle?.()
  const dispose = service.bindPowerLifecycle()
  disposeE2eePowerLifecycle = dispose
  return () => {
    if (disposeE2eePowerLifecycle === dispose) disposeE2eePowerLifecycle = undefined
    dispose()
  }
}
