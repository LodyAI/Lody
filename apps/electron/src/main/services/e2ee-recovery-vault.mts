export { recoveryHistoryBatcher } from './e2ee-recovery-history.mjs'
import {
  Bytes,
  memoryRecoveryEpochKeys,
  readWorkspaceRecoveryProgress,
  RecoveryVaults,
  type EpochStagedGroup,
  type PasswordKdfParams,
  type RecoveryVault,
  type WorkspaceRecoveryInput
} from '@lody/e2ee-core'
import {
  exportVerifiedState,
  getCommittedEpochStagingKey,
  hashRecordBytes,
  hasVerifiedRecordHash,
  hasVerifiedTip,
  type DeviceKeySigner,
  type LedgerView
} from '@lody/e2ee-core/protocol'
import { E2eePasskeyCancelled, type E2eePasskeyPort } from '@lody/platform/e2ee-passkey'
import {
  createVaultWithPasskey,
  enrollVaultPasskey,
  unlockVaultWithPasskey
} from '@lody/e2ee-client/passkey-unlock'
import {
  persistedRecoveryLedgerWithOffset,
  readRecoveryHistory,
  recoveryLedger,
  recoveryRestoreIncomplete,
  restoreVaultWorkspaces,
  retryDisplacedOriginal,
  type RecoveryHistoryPage,
  type RecoveryRestoreTarget,
  type VaultWorkspaceRestoreResult
} from '@lody/e2ee-client/recovery-restore'
import {
  abandonAccountVaultReplacementWorkflow,
  continueAccountVaultReplacementWorkflow,
  createVaultWithVerifiedFile,
  isVaultWorkspaceAccessLoss,
  planVaultReplacement,
  readVaultMethods,
  recoveryFetchEnvelope,
  recoverySubmitOriginal,
  recoveryWorkspaceStatus,
  replaceAccountVaultOneStep,
  syncVaultMethodsSummary,
  type RecoveryVaultReplacement,
  type VaultReplacementCreate,
  type VaultReplacementUnlock,
  type VaultReplacementWorkspace
} from '@lody/e2ee-client/vault-replacement'
export type {
  RecoveryVaultMethodsSummary,
  RecoveryVaultReplacement,
  VaultReplacementCreate,
  VaultReplacementUnlock
} from '@lody/e2ee-client/vault-replacement'
import {
  removeVaultPasswordGuarded,
  setVaultPasswordVerified
} from '@lody/e2ee-client/recovery-password'
import { recoveryServiceLocator } from '@lody/e2ee-client/recovery-locator'
import { sqliteRecoveryVaultLocalStore } from '@lody/e2ee-core/adapters/node-sqlite'
import { RecoveryVaultLocalStore, RecoveryVaultStore } from '@lody/e2ee-core/services'
import { E2eeTransitionRefusedError } from './e2ee-cloud-client.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { open, rename, rm, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Effect, Exit, Layer, Result, type Scope } from 'effect'

/** Missing or `on` enables recovery; `off` and malformed explicit values refuse. */
export const RECOVERY_VAULT_ENV = 'LODY_E2EE_RECOVERY_VAULT'
export const recoveryVaultEnabled = (env: NodeJS.ProcessEnv = process.env) => {
  const value = env[RECOVERY_VAULT_ENV]
  return value === undefined || value.trim() === 'on'
}

/**
 * The locator a desktop recovery file names and every open requires: the canonical
 * origin of this build's product site (`VITE_SITE_URL`), the same value mobile and Web
 * use, so one file opens on all of them. Cloud builds require the site at build time
 * (`electron.cloud.config.ts`); a build without a usable site has no recovery service,
 * so every recovery entry refuses as `disabled` before a passkey ceremony, save dialog
 * or vault write rather than failing later in core or leaving an orphaned platform
 * passkey. Never the Convex deployment URL: it may change while the site stays.
 */
export const recoveryVaultLocator = (siteUrl: string | undefined): string => {
  const locator = recoveryServiceLocator(siteUrl)
  if (locator === null) throw new Error('e2ee_recovery_disabled')
  return locator
}

/** A canonical vault-v1 file is about 150 bytes; anything larger is not one. */
export const MAX_RECOVERY_FILE_BYTES = 4096

/** Bounded read cap for detecting an iOS/mobile v2 JSON recovery bundle before CBOR parsing. */
export const MAX_RECOVERY_BUNDLE_INSPECT_BYTES = 256 * 1024

const publicCodes = new Set([
  'disabled',
  'invalid-input',
  'mobile-bundle',
  'exists',
  'replacing',
  'authentication',
  'rollback',
  'conflict',
  'storage',
  'missing',
  'random-unavailable',
  'prf-unavailable',
  'passkey-not-configured',
  'last-method'
])
/** Only stable, non-secret reason codes cross IPC; storage/backend detail stays in main. */
export function recoveryVaultFailure(error: unknown): Error {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
  if (error instanceof E2eePasskeyCancelled) return new Error('e2ee_recovery_cancelled')
  if (publicCodes.has(code)) return new Error(`e2ee_recovery_${code}`)
  if (code === 'locator-mismatch') return new Error('e2ee_recovery_authentication')
  if (typeof error === 'object' && error !== null && '_tag' in error) {
    if (error._tag === 'BackendError') return new Error('e2ee_recovery_unavailable')
    if (error._tag === 'LocalStoreError') return new Error('e2ee_recovery_storage')
  }
  return new Error('e2ee_recovery_failed')
}

/**
 * Replace `path` atomically. The temporary is created exclusively at 0600 beside the
 * target, so the material is never readable at a target's older mode, and a failed
 * write leaves any existing file untouched. `write` is a seam for failure tests.
 */
export async function saveRecoveryFile(
  path: string,
  file: Uint8Array,
  options: { readonly write?: (handle: FileHandle, file: Uint8Array) => Promise<unknown> } = {}
) {
  const temporary = join(dirname(path), `.lody-recovery-${randomUUID()}.tmp`)
  const write = options.write ?? ((handle, bytes) => handle.writeFile(bytes))
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await write(handle, file)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

interface RecoveryVaultIo {
  /** Absolute account-scoped journal file; holds pins and intents, never secrets. */
  readonly journalPath: string
  /** Opaque ciphertext storage; login gates retrieval only. */
  readonly store: RecoveryVaultStore['Service']
}
const vaults = (io: RecoveryVaultIo) =>
  RecoveryVaults.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(RecoveryVaultStore, io.store),
        Layer.effect(
          RecoveryVaultLocalStore,
          sqliteRecoveryVaultLocalStore({ path: io.journalPath, mode: 'create-or-open' })
        )
      )
    )
  )

const createVaultWithSavedFile = (
  io: RecoveryVaultIo & {
    readonly locator: string
    readonly persist: (file: Uint8Array) => Effect.Effect<Uint8Array, unknown>
    readonly beforeUpload?: (vaultId: string) => Effect.Effect<void, unknown>
  }
) =>
  Effect.gen(function* () {
    const reopened = yield* createVaultWithVerifiedFile({
      locator: io.locator,
      persist: io.persist,
      ...(io.beforeUpload ? { beforeUpload: io.beforeUpload } : {})
    })
    yield* syncVaultMethodsSummary(reopened)
    return { vaultId: reopened.vaultId }
  })

/**
 * Create the account vault and prove the saved file reopens it. One account has
 * one vault, so an existing vault stops this before anything is written. `persist`
 * writes the file and returns the bytes actually read back from disk; it runs before
 * any upload, because a vault without a saved file would block every later attempt,
 * and the vault is reopened from those bytes, never from the in-memory copy. If the
 * upload then fails, the saved file opens nothing. Every file copy owned here is wiped.
 */
export const createAccountRecoveryVault = (
  io: RecoveryVaultIo & {
    readonly locator: string
    readonly exists: Effect.Effect<boolean, unknown>
    readonly persist: (file: Uint8Array) => Effect.Effect<Uint8Array, unknown>
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (yield* io.exists) return yield* Effect.fail({ code: 'exists' })
      return yield* createVaultWithSavedFile(io)
    }).pipe(Effect.provide(vaults(io)))
  )

/** Create the account vault directly with a passkey PRF ceremony. */
export const createAccountRecoveryVaultWithPasskey = (
  io: RecoveryVaultIo & {
    readonly locator: string
    readonly exists: Effect.Effect<boolean, unknown>
    readonly port: E2eePasskeyPort
    readonly label: string
    /** Workspaces to back up with the vault this call just opened, so creating the
     * passkey vault and backing up This workspace take two passkey prompts, not three. */
    readonly targets?: readonly RecoveryWorkspaceTarget[]
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (yield* io.exists) return yield* Effect.fail({ code: 'exists' })
      const label = yield* Effect.try({
        try: () => passkeyLabel(io.label),
        catch: () => ({ code: 'invalid-input' })
      })
      const service = yield* RecoveryVaults
      const created = yield* createVaultWithPasskey({
        port: io.port,
        label,
        create: ({ vaultId, registration, assertion, label: verifiedLabel }) =>
          service.createWithPasskey({
            vaultId,
            locator: io.locator,
            registration,
            assertion,
            label: verifiedLabel
          })
      })
      yield* syncVaultMethodsSummary(created.vault, {
        revision: 0,
        hasPasskey: true,
        hasPassword: false
      })
      if (!io.targets) return { vaultId: created.vault.vaultId }
      // The vault exists from here on, so a setup failure is reported per workspace and
      // never fails the creation the person just confirmed.
      const results = yield* Effect.catch(setupTargetsWithVault(created.vault, io.targets), () =>
        Effect.succeed(
          io.targets!.map((target) => ({
            workspaceId: target.id,
            outcome: 'Failed' as const,
            recoverable: false
          }))
        )
      )
      return { vaultId: created.vault.vaultId, results }
    }).pipe(Effect.provide(vaults(io)))
  )

/** Create the account vault with an Argon2id password wrap and prove readback through the wire. */
export const createAccountRecoveryVaultWithPassword = (
  io: RecoveryVaultIo & {
    readonly locator: string
    readonly exists: Effect.Effect<boolean, unknown>
    readonly password: string
    readonly kdf?: PasswordKdfParams
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (yield* io.exists) return yield* Effect.fail({ code: 'exists' })
      const service = yield* RecoveryVaults
      const created = yield* service.createWithPassword({
        locator: io.locator,
        password: io.password,
        ...(io.kdf ? { kdf: io.kdf } : {})
      })
      yield* syncVaultMethodsSummary(created.vault, {
        revision: 0,
        hasPasskey: false,
        hasPassword: true
      })
      return { vaultId: created.vault.vaultId }
    }).pipe(Effect.provide(vaults(io)))
  )

/**
 * Start a whole-vault replacement: save a new file, reserve its vault, then upload.
 * The service binds a vault at its first write, so the reservation comes first, and
 * the old vault stays current throughout.
 */
export const beginAccountVaultReplacement = (
  io: RecoveryVaultIo & {
    readonly locator: string
    readonly replacement: RecoveryVaultReplacement
    readonly persist: (file: Uint8Array) => Effect.Effect<Uint8Array, unknown>
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const state = yield* io.replacement.state()
      if (!state.current) return yield* Effect.fail({ code: 'missing' })
      if (state.replacing) return yield* Effect.fail({ code: 'replacing' })
      return yield* createVaultWithSavedFile({
        ...io,
        beforeUpload: io.replacement.reserve
      })
    }).pipe(Effect.provide(vaults(io)))
  )

const SECURITY_EVENT_KINDS = new Set([
  'vault_replacement_reserved',
  'vault_replacement_finished',
  'personal_device_recovered'
])

/** Recent account security events this build can show, newest first. */
export const recentAccountSecurityEvents = (
  read: () => Effect.Effect<
    { readonly events: readonly { id: string; kind: string; occurredAt: number }[] },
    unknown
  >
) =>
  Effect.map(read(), ({ events }) =>
    events
      .filter((event) => SECURITY_EVENT_KINDS.has(event.kind))
      .map(({ id, kind, occurredAt }) => ({ id, kind, occurredAt }))
      .sort((a, b) => b.occurredAt - a.occurredAt)
  )

/** What a replacement would cover, and whether one is already running. */
export const recoveryReplacementPlan = (
  io: RecoveryVaultIo & {
    readonly replacement: Pick<RecoveryVaultReplacement, 'state'>
    readonly accountWorkspaces: Effect.Effect<
      readonly { readonly id: string; readonly name: string; readonly genesisHash?: string }[],
      unknown
    >
    readonly hasIdentity: (workspaceId: string) => Effect.Effect<boolean, unknown>
    /** The workspace's devices in this device's stored verified ledger. Main always passes
     * it; external harnesses that omit it get the journal-only status. */
    readonly ledgerDevices?: (workspaceId: string) => Parameters<typeof recoveryWorkspaceStatus>[1]
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const [state, workspaces] = yield* Effect.all(
        [io.replacement.state(), io.accountWorkspaces],
        { concurrency: 'unbounded' }
      )
      const local = yield* RecoveryVaultLocalStore
      const readMethods = (vaultId: string | null, isReplacing: boolean) =>
        vaultId !== null && typeof io.store?.readEntry === 'function'
          ? readVaultMethods({ vaultId, store: io.store, local, isReplacing })
          : Effect.succeed(undefined)
      const [methods, replacingMethods] = yield* Effect.all(
        [readMethods(state.current, false), readMethods(state.replacing, true)],
        { concurrency: 'unbounded' }
      )
      // One workspace whose identity cannot be read right now (a removal still erasing, a
      // busy lease, a failed close) is shown as unknown and not acted on; it must not take
      // the whole plan, and with it every other workspace's controls, down with it.
      const unreadable = new Set<string>()
      const usable = (id: string) =>
        Effect.flatMap(
          Effect.catch(io.hasIdentity(id), () =>
            Effect.sync(() => {
              unreadable.add(id)
              return false
            })
          ),
          (has) =>
            has
              ? Effect.map(recoveryRestoreIncomplete(local, id), (incomplete) => !incomplete)
              : Effect.succeed(false)
        )
      const progress = state.current
        ? yield* readWorkspaceRecoveryProgress(local, state.current)
        : []
      const usableIds = new Set(
        yield* Effect.filter(
          workspaces.map((row) => row.id),
          usable
        )
      )
      const rows = yield* Effect.forEach(workspaces, ({ id, name, genesisHash }) =>
        Effect.map(
          unreadable.has(id)
            ? Effect.succeed({ kind: 'unknown' } as const)
            : Effect.suspend(() => {
                const row = progress.find((entry) => entry.genesis === genesisHash)
                return recoveryWorkspaceStatus(
                  row,
                  io.ledgerDevices
                    ? io.ledgerDevices(id)
                    : Effect.succeed(
                        row?.recoveryDevice ? [{ key: row.recoveryDevice, kind: 'recovery' }] : []
                      )
                )
              }),
          (status) => ({ id, name, status })
        )
      )
      const plan = planVaultReplacement(rows, usableIds)
      return {
        hasVault: state.current !== null,
        replaceable: state.current !== null,
        replacing: state.replacing !== null,
        ...(methods ? { methods } : {}),
        ...(replacingMethods ? { replacingMethods } : {}),
        ...plan
      }
    }).pipe(Effect.provide(vaults(io)))
  )

/** One workspace this device acts on: its service ports and the host's recovery owner. */
export interface RecoveryWorkspaceTarget {
  readonly id: string
  readonly name: string
  readonly append: (request: {
    readonly workspaceId: string
    readonly requestId: string
    readonly recordHex: string
    readonly evidenceHex?: string
    readonly credentialHash?: string
    readonly signerCredential?: string
  }) => Effect.Effect<{ readonly status: 'committed' | 'conflict' }, unknown>
  readonly refresh: () => Effect.Effect<void, unknown>
  readonly mailbox: Parameters<typeof recoveryFetchEnvelope>[0]['mailbox']
  readonly deliver: () => Effect.Effect<void, unknown>
  readonly staged?: Parameters<typeof recoveryFetchEnvelope>[0]['staged']
  readonly owner: (ports: {
    readonly vault: RecoveryVault
    readonly local: RecoveryVaultLocalStore['Service']
    readonly submitOriginal: WorkspaceRecoveryInput['submitOriginal']
    readonly fetchCurrentEnvelope: WorkspaceRecoveryInput['fetchCurrentEnvelope']
  }) => Effect.Effect<Omit<VaultReplacementWorkspace, 'id' | 'name'>, unknown, Scope.Scope>
  readonly abandonOwner: (ports: {
    readonly vaultId: string
    readonly local: RecoveryVaultLocalStore['Service']
    readonly submitOriginal: WorkspaceRecoveryInput['submitOriginal']
  }) => Effect.Effect<
    {
      readonly revokeOwnRecoveryDevice: () => Effect.Effect<{ readonly outcome: string }, unknown>
    },
    unknown,
    Scope.Scope
  >
}

/** Report a record refused for its position as a conflict, so core checks the verified
 * ledger and re-signs a displaced original instead of resending it forever. */
const appendOrConflict = (
  append: RecoveryWorkspaceTarget['append'],
  request: Parameters<RecoveryWorkspaceTarget['append']>[0]
) =>
  Effect.catchIf(
    append(request),
    (error) => error instanceof E2eeTransitionRefusedError,
    () => Effect.succeed({ status: 'conflict' as const })
  )

const submitFor = (target: RecoveryWorkspaceTarget) =>
  recoverySubmitOriginal({
    append: (request) => appendOrConflict(target.append, { workspaceId: target.id, ...request }),
    refresh: target.refresh
  })

const openWorkspaceOwner = (
  target: RecoveryWorkspaceTarget,
  vault: RecoveryVault,
  local: RecoveryVaultLocalStore['Service']
) =>
  Effect.map(
    target.owner({
      vault,
      local,
      submitOriginal: submitFor(target),
      fetchCurrentEnvelope: recoveryFetchEnvelope(target)
    }),
    (owner) => ({ ...owner, setup: () => retryDisplacedOriginal(owner.setup()) })
  )

const openWorkspaceTargets = <T extends object>(
  targets: readonly RecoveryWorkspaceTarget[],
  openTarget: (target: RecoveryWorkspaceTarget) => Effect.Effect<T, unknown, Scope.Scope>
) =>
  Effect.gen(function* () {
    const workspaces: Array<{ readonly id: string; readonly name: string } & T> = []
    for (const target of targets) {
      const opened = yield* Effect.result(openTarget(target))
      if (Result.isFailure(opened)) {
        if (isVaultWorkspaceAccessLoss(opened.failure)) continue
        return yield* Effect.fail(opened.failure)
      }
      workspaces.push({ id: target.id, name: target.name, ...opened.success })
    }
    return workspaces
  })

const openReplacementWorkspaces = (
  targets: readonly RecoveryWorkspaceTarget[],
  vault: RecoveryVault,
  local: RecoveryVaultLocalStore['Service']
) => openWorkspaceTargets(targets, (target) => openWorkspaceOwner(target, vault, local))

/**
 * One-step whole-vault replacement: reserve and create a password, passkey or file vault,
 * prove every covered workspace, revoke old Rs and retire the old vault in one scope.
 */
export const replaceAccountRecoveryVault = (
  io: RecoveryVaultIo & {
    readonly locator: string
    readonly create: VaultReplacementCreate
    readonly compromised: boolean
    readonly replacement: RecoveryVaultReplacement
    readonly workspaces: readonly RecoveryWorkspaceTarget[]
  }
) =>
  replaceAccountVaultOneStep({
    locator: io.locator,
    create: io.create,
    compromised: io.compromised,
    replacement: io.replacement,
    openWorkspaces: (vault, local) => openReplacementWorkspaces(io.workspaces, vault, local)
  }).pipe(Effect.provide(vaults(io)))

/**
 * Finish a replacement from its new unlock method (file, passkey or password): each
 * workspace passes a real envelope test, then old Rs are revoked, then the new vault
 * becomes current. Rerunning resumes.
 */
export const continueAccountVaultReplacement = (
  io: RecoveryVaultIo & {
    readonly locator: string
    readonly compromised: boolean
    readonly replacement: RecoveryVaultReplacement
    readonly workspaces: readonly RecoveryWorkspaceTarget[]
  } & ({ readonly unlock: VaultReplacementUnlock } | { readonly file: Uint8Array })
) =>
  continueAccountVaultReplacementWorkflow({
    locator: io.locator,
    unlock: 'unlock' in io ? io.unlock : { method: 'file', file: io.file },
    compromised: io.compromised,
    replacement: io.replacement,
    openWorkspaces: (vault, local) => openReplacementWorkspaces(io.workspaces, vault, local)
  }).pipe(Effect.provide(vaults(io)))

/**
 * Give up an unfinished replacement. This works without the new vault secret: each
 * workspace's journal names the new R, which is revoked before the vault retires.
 */
export const abandonAccountVaultReplacement = (
  io: RecoveryVaultIo & {
    readonly replacement: RecoveryVaultReplacement
    readonly workspaces: readonly RecoveryWorkspaceTarget[]
  }
) =>
  abandonAccountVaultReplacementWorkflow({
    replacement: io.replacement,
    openAbandonWorkspaces: (vaultId, local) =>
      openWorkspaceTargets(io.workspaces, (target) =>
        target.abandonOwner({
          vaultId,
          local,
          submitOriginal: submitFor(target)
        })
      )
  }).pipe(Effect.provide(vaults(io)))

/**
 * How a vault opens: the recovery file, a passkey ceremony, or a recovery password.
 * `locator` is the signed-in service's (`recoveryVaultLocator`); a file naming another fails.
 */
export type RecoveryUnlock =
  | { readonly file: Uint8Array; readonly locator: string }
  | { readonly passkey: E2eePasskeyPort; readonly locator: string }
  | {
      readonly password: string
      readonly locator: string
      readonly vaultId?: string
      readonly replacement?: Pick<RecoveryVaultReplacement, 'state'>
    }

const openVault = (unlock: RecoveryUnlock) =>
  Effect.gen(function* () {
    const service = yield* RecoveryVaults
    if ('file' in unlock)
      return yield* service.open({
        recoveryFile: new Uint8Array(unlock.file),
        locator: unlock.locator
      })
    if ('passkey' in unlock)
      return yield* unlockVaultWithPasskey({
        port: unlock.passkey,
        open: ({ vaultId, credential }) =>
          service.openWithPasskey({ vaultId, locator: unlock.locator, credential })
      })
    const vaultId =
      unlock.vaultId ?? (unlock.replacement ? (yield* unlock.replacement.state()).current : null)
    if (!vaultId) return yield* Effect.fail({ code: 'missing' })
    return yield* service.openWithPassword({
      vaultId,
      locator: unlock.locator,
      password: unlock.password
    })
  })

/** Save and upload an offline recovery file for an existing passkey- or password-created vault. */
export const saveAccountRecoveryFile = (
  io: RecoveryVaultIo & {
    readonly unlock: RecoveryUnlock
    readonly replacement: Pick<RecoveryVaultReplacement, 'state'>
    readonly persist: (file: Uint8Array) => Effect.Effect<Uint8Array, unknown>
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      const { current } = yield* io.replacement.state()
      if (vault.vaultId !== current) return yield* Effect.fail({ code: 'authentication' })
      const service = yield* RecoveryVaults
      let saved: Uint8Array = new Uint8Array()
      return yield* Effect.gen(function* () {
        const created = yield* vault.createRecoveryFile({
          persistFile: (file) =>
            io.persist(new Uint8Array(file)).pipe(
              Effect.flatMap((read) => {
                saved = read
                return read.length === file.length && read.every((byte, i) => byte === file[i])
                  ? Effect.void
                  : Effect.fail({ code: 'storage' })
              })
            )
        })
        created.recoveryFile.fill(0)
        const reopened = yield* service.open({
          recoveryFile: new Uint8Array(saved),
          locator: vault.locator
        })
        if (reopened.vaultId !== vault.vaultId)
          return yield* Effect.fail({ code: 'authentication' })
        yield* syncVaultMethodsSummary(reopened)
        return { vaultId: reopened.vaultId }
      }).pipe(Effect.ensuring(Effect.sync(() => saved.fill(0))))
    }).pipe(Effect.provide(vaults(io)))
  )

/** Set or rotate the account vault's Argon2id password wrap, reopening to verify. */
export const setRecoveryPassword = (
  io: RecoveryVaultIo & {
    readonly unlock: RecoveryUnlock
    readonly replacement: Pick<RecoveryVaultReplacement, 'state'>
    readonly password: string
    readonly kdf?: PasswordKdfParams
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      const { current } = yield* io.replacement.state()
      if (vault.vaultId !== current) return yield* Effect.fail({ code: 'authentication' })
      const reopened = yield* setVaultPasswordVerified(vault, {
        password: io.password,
        ...(io.kdf ? { kdf: io.kdf } : {})
      })
      yield* syncVaultMethodsSummary(reopened)
      return { hasPassword: true as const }
    }).pipe(Effect.provide(vaults(io)))
  )

/** Remove the account vault's password wrap once at least one other unlock method exists. */
export const removeRecoveryPassword = (
  io: RecoveryVaultIo & {
    readonly unlock: RecoveryUnlock
    readonly replacement: Pick<RecoveryVaultReplacement, 'state'>
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      const { current } = yield* io.replacement.state()
      if (vault.vaultId !== current) return yield* Effect.fail({ code: 'authentication' })
      return yield* removeVaultPasswordGuarded(vault).pipe(
        Effect.tap(() => syncVaultMethodsSummary(vault))
      )
    }).pipe(Effect.provide(vaults(io)))
  )

/** The name a user gives a passkey, as stored in the encrypted index. */
export function passkeyLabel(input: unknown): string {
  const label = typeof input === 'string' ? input.trim().replace(/\s+/g, ' ') : ''
  if (!label || label.length > 64) throw new Error('e2ee_recovery_invalid-input')
  return label
}

/** A readable default that names the device, never its host name. */
export function defaultPasskeyLabel(input: {
  readonly platform: string
  readonly systemVersion: string
}): string {
  if (input.platform !== 'darwin') return 'This device'
  return input.systemVersion ? `Mac · macOS ${input.systemVersion}` : 'Mac'
}

/** Add a passkey to the account's vault using any active unlock method. */
export const enrollRecoveryPasskey = (
  io: RecoveryVaultIo & {
    readonly port: E2eePasskeyPort
    readonly label: string
  } & (
      | { readonly file: Uint8Array; readonly locator: string }
      | { readonly unlock: RecoveryUnlock }
    )
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(
        'unlock' in io ? io.unlock : { file: io.file, locator: io.locator }
      )
      const label = yield* Effect.try({
        try: () => passkeyLabel(io.label),
        catch: () => ({ code: 'invalid-input' })
      })
      yield* enrollVaultPasskey({ port: io.port, vault, label })
      const passkeys = yield* vault.listPasskeys()
      yield* syncVaultMethodsSummary(vault)
      return { passkeys: passkeys.length, labels: passkeys.map((row) => row.label) }
    }).pipe(Effect.provide(vaults(io)))
  )

/** The passkeys enrolled on the account's vault. Listing them needs V. */
export const listRecoveryPasskeys = (io: RecoveryVaultIo & { readonly unlock: RecoveryUnlock }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      const state = yield* passkeyState(vault)
      yield* syncVaultMethodsSummary(vault)
      return state
    }).pipe(Effect.provide(vaults(io)))
  )

const passkeyState = (vault: RecoveryVault) =>
  Effect.gen(function* () {
    return {
      passkeys: (yield* vault.listPasskeys()).map(({ entryId, label }) => ({ entryId, label })),
      /** Removal began here but did not finish: these may still unlock the vault. */
      pending: yield* vault.pendingPasskeyRemovals()
    }
  })

/**
 * Remove a passkey: the index is committed first, then its wrap is deleted. This stops
 * future use only; a copy of the wrap taken earlier still opens V with that passkey.
 */
export const removeRecoveryPasskey = (
  io: RecoveryVaultIo & { readonly unlock: RecoveryUnlock; readonly entryId: string }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      const removed = yield* Effect.exit(vault.removePasskey(io.entryId))
      const state = yield* passkeyState(vault)
      yield* syncVaultMethodsSummary(vault)
      // Unfinished is not removed: report it, so the user does not assume it stopped working.
      if (Exit.isFailure(removed) && !state.pending.some((row) => row.entryId === io.entryId))
        return yield* Effect.failCause(removed.cause)
      return { removed: Exit.isSuccess(removed), ...state }
    }).pipe(Effect.provide(vaults(io)))
  )

/** Set up recovery for one workspace, opening the vault with its file, passkey or password. */
export const setupWorkspaceRecovery = (
  io: RecoveryVaultIo & {
    readonly unlock: RecoveryUnlock
    readonly replacement: Pick<RecoveryVaultReplacement, 'state'>
    readonly target: RecoveryWorkspaceTarget
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      const { current } = yield* io.replacement.state()
      if (vault.vaultId !== current) return yield* Effect.fail({ code: 'authentication' })
      yield* syncVaultMethodsSummary(vault)
      const owner = yield* openWorkspaceOwner(io.target, vault, yield* RecoveryVaultLocalStore)
      const result = yield* owner.setup()
      return { outcome: result.outcome, recoverable: result.status.recoverable }
    }).pipe(Effect.provide(vaults(io)))
  )

/** Set up each target with a vault that is already open. Each workspace settles on its
 * own: a failure is reported for that workspace and the rest continue. */
const setupTargetsWithVault = (
  vault: Parameters<typeof openWorkspaceOwner>[1],
  targets: readonly RecoveryWorkspaceTarget[]
) =>
  Effect.gen(function* () {
    const local = yield* RecoveryVaultLocalStore
    const lanes = new Map<string, Array<{ target: RecoveryWorkspaceTarget; position: number }>>()
    targets.forEach((target, position) => {
      const lane = lanes.get(target.id) ?? []
      lane.push({ target, position })
      lanes.set(target.id, lane)
    })
    const results = new Map<
      number,
      { workspaceId: string; outcome: string; recoverable: boolean }
    >()
    yield* Effect.forEach(
      lanes.values(),
      (lane) =>
        Effect.gen(function* () {
          for (const { target, position } of lane) {
            const result = Effect.map(
              Effect.exit(
                Effect.flatMap(openWorkspaceOwner(target, vault, local), (owner) => owner.setup())
              ),
              (exit) =>
                Exit.isSuccess(exit)
                  ? {
                      workspaceId: target.id,
                      outcome: exit.value.outcome,
                      recoverable: exit.value.status.recoverable
                    }
                  : { workspaceId: target.id, outcome: 'Failed' as const, recoverable: false }
            )
            results.set(position, yield* result)
          }
        }),
      { concurrency: 4, discard: true }
    )
    return [...results].sort(([a], [b]) => a - b).map(([, result]) => result)
  })

/** Set up recovery for several workspaces with one vault open, so a passkey, file or
 * password unlocks once. Each workspace settles on its own: a failure is reported for that
 * workspace and the rest continue. A vault that is not the current one fails the call. */
export const setupWorkspacesRecovery = (
  io: RecoveryVaultIo & {
    readonly unlock: RecoveryUnlock
    readonly replacement: Pick<RecoveryVaultReplacement, 'state'>
    readonly targets: readonly RecoveryWorkspaceTarget[]
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      const { current } = yield* io.replacement.state()
      if (vault.vaultId !== current) return yield* Effect.fail({ code: 'authentication' })
      yield* syncVaultMethodsSummary(vault)
      return yield* setupTargetsWithVault(vault, io.targets)
    }).pipe(Effect.provide(vaults(io)))
  )

/** Build a restore target from the service and this device's identity store. */
export const recoveryRestoreTarget = <P extends RecoveryHistoryPage>(input: {
  readonly id: string
  readonly name: string
  readonly genesisHash: string
  readonly append: RecoveryWorkspaceTarget['append']
  readonly hasIdentity: () => boolean | 'unknown'
  readonly history: (next?: {
    readonly fromIndex?: number
    readonly limit?: number
    readonly cursor?: string
    readonly checkpoint?: P['checkpoint']
  }) => Effect.Effect<P, unknown>
  readonly mailbox: RecoveryWorkspaceTarget['mailbox']
  readonly stagedGroup: (
    credential: string,
    key: Result.Result.Success<ReturnType<typeof getCommittedEpochStagingKey>>
  ) => Effect.Effect<EpochStagedGroup | null, unknown>
  readonly identity: (pin: {
    readonly genesisHash: string
    readonly genesisRecordHex: string
    readonly membershipId: string
  }) => Effect.Effect<
    {
      readonly device: {
        readonly publicKey: Bytes.SigningPublicKey
        readonly enc: Bytes.EncryptionPublicKey
        readonly ledgerSigner: DeviceKeySigner
      }
      readonly credentialHash: string
    },
    unknown
  >
  readonly adopt: (join: {
    readonly genesisRecordHex: string
    readonly membershipId: string
    readonly endorser: string
    readonly pairingSessionId: string
    readonly pages: readonly P[]
    readonly view?: LedgerView
    readonly offset?: string
    readonly fetchHistory?: (next?: {
      readonly fromIndex?: number
      readonly limit?: number
      readonly cursor?: string
      readonly checkpoint?: P['checkpoint']
    }) => Effect.Effect<P, unknown>
    readonly deviceId?: string
    readonly recovered: readonly (readonly [number, Bytes.EpochKey])[]
  }) => Effect.Effect<void, unknown>
}): RecoveryRestoreTarget => {
  let prepared: Exit.Exit<P, unknown> | undefined
  const read = (next?: Parameters<typeof input.history>[0]) =>
    Effect.suspend(() => {
      if (
        (next && ('cursor' in next || (next.fromIndex !== undefined && next.fromIndex !== 0))) ||
        prepared === undefined
      )
        return input.history(next)
      const page = prepared
      prepared = undefined
      return Exit.isSuccess(page) ? Effect.succeed(page.value) : Effect.failCause(page.cause)
    })
  return {
    id: input.id,
    name: input.name,
    genesisHash: input.genesisHash,
    hasIdentity: input.hasIdentity,
    prepareHistory: () =>
      Effect.map(Effect.exit(input.history({ fromIndex: 0, limit: 129 })), (page) => {
        prepared = page
      }),
    connect: (anchor) =>
      Effect.gen(function* () {
        const hexOf = (value: Uint8Array) => Buffer.from(value).toString('hex')
        const genesisRecordHex = hexOf(anchor.genesisRecord)
        const membershipId = hexOf(anchor.membershipId.toBytes())
        const { device, credentialHash } = yield* input.identity({
          genesisHash: input.genesisHash,
          genesisRecordHex,
          membershipId
        })
        const keys = memoryRecoveryEpochKeys()
        yield* Effect.addFinalizer(() => Effect.sync(() => keys.dispose()))
        let cachedState: { readonly view: LedgerView; readonly offset?: string } | undefined
        let cachedPages: P[] = []
        const loadLedger = anchor.local
          ? persistedRecoveryLedgerWithOffset({
              workspaceId: input.id,
              genesis: anchor.genesis,
              local: anchor.local,
              expectedTip: anchor.trustTip,
              readPage: (query) =>
                Effect.tap(
                  'cursor' in query
                    ? input.history({ cursor: query.cursor })
                    : query.fromIndex === 0
                      ? read({ fromIndex: 0, limit: query.limit })
                      : input.history({ fromIndex: query.fromIndex, limit: query.limit }),
                  (page) =>
                    Effect.sync(() => {
                      if (page.startIndex === 0) {
                        cachedPages = [page]
                      } else if (
                        cachedPages.length > 0 &&
                        cachedPages.at(-1)!.startIndex + cachedPages.at(-1)!.recordsHex.length ===
                          page.startIndex
                      ) {
                        cachedPages.push(page)
                      }
                    })
                )
            })
          : () =>
              Effect.map(
                recoveryLedger({
                  genesis: anchor.genesis,
                  pages: () =>
                    Effect.tap(
                      readRecoveryHistory<P, unknown>((next) => read(next)),
                      (rows) =>
                        Effect.sync(() => {
                          cachedPages = [...rows]
                        })
                    )
                })(),
                (view) => ({ view, offset: cachedPages.at(-1)?.position })
              )
        const ledgerState = () =>
          cachedState
            ? Effect.succeed(cachedState)
            : Effect.tap(loadLedger(), (state) =>
                Effect.sync(() => {
                  cachedState = state
                })
              )
        const ledger = () => Effect.map(ledgerState(), ({ view }) => view)
        // Identity-bound across first admission, failed adoption and later R-only key repair.
        const pairingSessionId = createHash('sha256')
          .update('lody-e2ee/recovery-personal-join/v1\0')
          .update(anchor.genesis.toBytes())
          .update(device.publicKey.toBytes())
          .update(anchor.recovery.toBytes())
          .digest('hex')
          .slice(0, 32)
        return {
          personalSigner: device.ledgerSigner,
          personal: { ...device, encryptionPublicKey: device.enc },
          ledger,
          installed: keys,
          fetchCurrentEnvelope: recoveryFetchEnvelope({
            mailbox: input.mailbox,
            // No device of this user is left to deliver; R's own envelope must already exist.
            deliver: () => Effect.void,
            staged: (credential, epoch) =>
              Effect.flatMap(ledger(), (view) => {
                const key = getCommittedEpochStagingKey(view, epoch)
                return Result.isSuccess(key)
                  ? input.stagedGroup(credential, key.success)
                  : Effect.succeed(null)
              })
          }),
          submitOriginalAsRecovery: (record, _identity, credential, evidence) =>
            Effect.gen(function* () {
              const admission = hexOf(hashRecordBytes(record).toBytes())
              // A retry after a failed install: reuse the verified persisted view instead of rereading from genesis.
              if (anchor.local) {
                const current = yield* ledgerState()
                if (
                  Result.getOrElse(
                    hasVerifiedRecordHash(current.view, hashRecordBytes(record)),
                    () => false
                  )
                ) {
                  credential.fill(0)
                  return { outcome: 'Committed', record: new Uint8Array(record) } as const
                }
              } else {
                const pages = yield* readRecoveryHistory((next) => input.history(next))
                if (pages.some((page) => page.recordsHex.includes(hexOf(record)))) {
                  credential.fill(0)
                  return { outcome: 'Committed', record: new Uint8Array(record) } as const
                }
              }
              const reply = yield* appendOrConflict(input.append, {
                workspaceId: input.id,
                requestId: admission,
                recordHex: hexOf(record),
                ...(evidence ? { evidenceHex: hexOf(evidence), credentialHash } : {}),
                signerCredential: hexOf(credential)
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    cachedState = undefined
                  })
                )
              )
              credential.fill(0)
              return {
                outcome: reply.status === 'committed' ? 'Committed' : 'Conflict',
                record: new Uint8Array(record)
              } as const
            }),
          acquirePersonal: () => Effect.fail({ code: 'invalid-input' }),
          recovered: keys.entries,
          adopt: (recovered) => {
            const targetDeviceId = device.ledgerSigner?.deviceId
            const deviceIdField = targetDeviceId ? { deviceId: hexOf(targetDeviceId) } : {}
            return anchor.local
              ? Effect.flatMap(ledgerState(), (finalState) =>
                  input.adopt({
                    genesisRecordHex,
                    membershipId,
                    endorser: hexOf(anchor.recovery.toBytes()),
                    pairingSessionId,
                    ...deviceIdField,
                    pages: cachedPages,
                    view: finalState.view,
                    offset: finalState.offset,
                    fetchHistory: input.history,
                    recovered
                  })
                )
              : Effect.flatMap(
                  readRecoveryHistory<P, unknown>((next) => input.history(next)),
                  (pages) =>
                    input.adopt({
                      genesisRecordHex,
                      membershipId,
                      endorser: hexOf(anchor.recovery.toBytes()),
                      pairingSessionId,
                      ...deviceIdField,
                      pages,
                      recovered
                    })
                )
          }
        }
      })
  }
}

/** Restore every workspace a file, passkey or password covers. See `restoreVaultWorkspaces`. */
export const restoreAccountWorkspaces = (
  io: RecoveryVaultIo & {
    readonly unlock: RecoveryUnlock
    readonly workspaces: readonly RecoveryRestoreTarget[]
    readonly onResult?: (result: VaultWorkspaceRestoreResult) => Effect.Effect<void>
  }
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const vault = yield* openVault(io.unlock)
      yield* syncVaultMethodsSummary(vault)
      return yield* restoreVaultWorkspaces({
        vault,
        local: yield* RecoveryVaultLocalStore,
        targets: io.workspaces,
        onResult: io.onResult
      })
    }).pipe(Effect.provide(vaults(io)))
  )

const MOBILE_RECOVERY_BUNDLE_KIND = 'lody-e2ee-recovery-bundle'

/** Detect an iOS/mobile v2 JSON recovery bundle before CBOR `parseRecoveryFile`. */
export function isMobileRecoveryBundleJson(bytes: Uint8Array): boolean {
  if (bytes.length === 0 || bytes.length > MAX_RECOVERY_BUNDLE_INSPECT_BYTES) return false
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).trimStart()
  if (!text.startsWith('{')) return false
  try {
    const parsed: unknown = JSON.parse(text)
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).kind === MOBILE_RECOVERY_BUNDLE_KIND
    )
  } catch {
    return false
  }
}

/**
 * Read a user-selected recovery file with bounded inspection for larger mobile JSON
 * bundles before enforcing the desktop CBOR recovery file size limit.
 */
export async function readRecoveryFile(path: string): Promise<Uint8Array> {
  const handle = await open(path, 'r')
  try {
    const buffer = new Uint8Array(MAX_RECOVERY_BUNDLE_INSPECT_BYTES + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    const slice = buffer.subarray(0, offset)
    if (offset <= MAX_RECOVERY_BUNDLE_INSPECT_BYTES && isMobileRecoveryBundleJson(slice)) {
      buffer.fill(0)
      throw new Error('e2ee_recovery_mobile-bundle')
    }
    if (offset > MAX_RECOVERY_FILE_BYTES) {
      buffer.fill(0)
      throw new Error('e2ee_recovery_invalid-input')
    }
    const copy = slice.slice()
    buffer.fill(0)
    return copy
  } finally {
    await handle.close()
  }
}

/**
 * Open a vault from a user-supplied recovery file and authenticate its index.
 * This proves the file and the service ciphertext still unlock together; it does
 * not restore a workspace, confirm a trust anchor or admit a device.
 */
export const inspectRecoveryFile = (
  io: RecoveryVaultIo & { readonly file: Uint8Array; readonly locator: string }
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => new Uint8Array(io.file)),
    (file) =>
      Effect.scoped(
        Effect.gen(function* () {
          if (isMobileRecoveryBundleJson(file)) return yield* Effect.fail({ code: 'mobile-bundle' })
          if (file.length === 0 || file.length > MAX_RECOVERY_FILE_BYTES)
            return yield* Effect.fail({ code: 'invalid-input' })
          const vault = yield* (yield* RecoveryVaults).open({
            recoveryFile: file,
            locator: io.locator
          })
          const index = yield* vault.readIndex()
          return {
            vaultId: vault.vaultId,
            workspaces: index.value.entries.filter((entry) => !entry.retired).length
          }
        }).pipe(Effect.provide(vaults(io)))
      ),
    (file) => Effect.sync(() => file.fill(0))
  )

/** Adopt verified recovery history once, or repair keys on the existing completed identity.
 * Only missing identity permits preparing a join; corruption and foreign pins propagate.
 * All history is already fetched, so this local owner turn performs no network work. */
type AdoptedWorkspaceOwner = {
  readonly accountId?: string
  readonly generation?: number
  readonly bootstrap: Pick<
    Effect.Success<ReturnType<typeof import('./e2ee-bootstrap.mjs').makeDesktopE2eeBootstrap>>,
    'creationFor' | 'prepareRecoveryPersonalJoin' | 'acceptPersonalHistory'
  > &
    Partial<
      Pick<
        Effect.Success<ReturnType<typeof import('./e2ee-bootstrap.mjs').makeDesktopE2eeBootstrap>>,
        'acceptPersonalRetained'
      >
    >
  readonly host: Pick<
    Effect.Success<ReturnType<typeof import('./e2ee-runtime.mjs').makeDesktopE2eeRuntimeHost>>,
    'open' | 'ingestLedgerRecords' | 'installRecoveredKeys'
  > &
    Partial<
      Pick<
        Effect.Success<ReturnType<typeof import('./e2ee-runtime.mjs').makeDesktopE2eeRuntimeHost>>,
        'hasVerifiedTip'
      >
    >
}

const verifyPageMatchesView = (
  view: LedgerView,
  page: { readonly startIndex: number; readonly recordsHex: readonly string[] }
): boolean => {
  if (!page.recordsHex.length || page.startIndex >= view.length) return true
  const end = page.startIndex + page.recordsHex.length
  const checkLength = Math.min(end, view.length)
  const hex = page.recordsHex[checkLength - 1 - page.startIndex]
  if (
    typeof hex !== 'string' ||
    hex.length === 0 ||
    hex.length % 2 !== 0 ||
    !/^[0-9a-f]+$/i.test(hex)
  )
    return false
  const head = hashRecordBytes(Buffer.from(hex, 'hex'))
  return Result.getOrElse(hasVerifiedTip(view, { head, length: checkLength }), () => false)
}

export function scopedRecoveryOwner<O extends { readonly accountId: string }>(input: {
  readonly expectedAccountId: string
  readonly expectedGeneration: number
  readonly currentIdentity: () => {
    readonly userId: string | null | undefined
    readonly generation: number
  }
  readonly withAccount: <A>(
    use: (owner: O) => Effect.Effect<A, unknown>
  ) => Effect.Effect<A, unknown>
}) {
  return function runScoped<A>(
    use: (owner: O & { readonly generation: number }) => Effect.Effect<A, unknown>
  ): Effect.Effect<A, unknown> {
    return input.withAccount((owner) => {
      const latest = input.currentIdentity()
      if (
        owner.accountId !== input.expectedAccountId ||
        latest.userId !== input.expectedAccountId ||
        latest.generation !== input.expectedGeneration
      )
        return Effect.fail({ code: 'conflict' })
      return use({ ...owner, generation: latest.generation })
    })
  }
}

export const adoptRecoveredWorkspace = Effect.fnUntraced(function* (input: {
  readonly workspaceId: string
  readonly genesisHash: string
  readonly expectedAccountId?: string
  readonly expectedGeneration?: number
  readonly join: {
    readonly genesisRecordHex: string
    readonly membershipId: string
    readonly endorser: string
    readonly pairingSessionId: string
    readonly deviceId?: string
    readonly pages: readonly import('@lody/cloud-api').E2eeWorkspaceHistoryPage[]
    readonly view?: LedgerView
    readonly offset?: string
    readonly fetchHistory?: (next?: {
      readonly fromIndex?: number
      readonly limit?: number
      readonly cursor?: string
      readonly checkpoint?: import('@lody/cloud-api').E2eeWorkspaceHistoryPage['checkpoint']
    }) => Effect.Effect<import('@lody/cloud-api').E2eeWorkspaceHistoryPage, unknown>
    readonly recovered: readonly (readonly [number, Bytes.EpochKey])[]
  }
  readonly bootstrap?: AdoptedWorkspaceOwner['bootstrap']
  readonly host?: AdoptedWorkspaceOwner['host']
  readonly withOwner?: <A>(
    use: (owner: AdoptedWorkspaceOwner) => Effect.Effect<A, unknown>
  ) => Effect.Effect<A, unknown>
}) {
  const { workspaceId, genesisHash, join } = input
  let pinnedAccountId = input.expectedAccountId
  let pinnedGeneration = input.expectedGeneration
  let pinnedDeviceId = join.deviceId
  const verifyOwnerScope = (owner: AdoptedWorkspaceOwner) => {
    if (pinnedAccountId !== undefined) {
      if (owner.accountId !== pinnedAccountId) return Effect.fail({ code: 'conflict' })
    } else if (owner.accountId !== undefined) {
      pinnedAccountId = owner.accountId
    }
    if (pinnedGeneration !== undefined) {
      if (owner.generation !== pinnedGeneration) return Effect.fail({ code: 'conflict' })
    } else if (owner.generation !== undefined) {
      pinnedGeneration = owner.generation
    }
    return Effect.void
  }
  const verifyOpenedDevice = (opened: { readonly deviceId?: string }) => {
    if (pinnedDeviceId !== undefined) {
      if (opened.deviceId !== pinnedDeviceId) return Effect.fail({ code: 'conflict' })
    } else if (opened.deviceId !== undefined) {
      pinnedDeviceId = opened.deviceId
    }
    return Effect.void
  }
  const withOwner: <A>(
    use: (owner: AdoptedWorkspaceOwner) => Effect.Effect<A, unknown>
  ) => Effect.Effect<A, unknown> =
    input.withOwner ??
    ((use) => {
      if (!input.bootstrap || !input.host) return Effect.fail({ code: 'invalid-input' })
      return use({ bootstrap: input.bootstrap, host: input.host })
    })
  const verifyBinding = (bootstrap: AdoptedWorkspaceOwner['bootstrap']) =>
    Effect.gen(function* () {
      const existing = yield* bootstrap.creationFor(workspaceId)
      if (
        existing.genesisHash !== genesisHash ||
        Buffer.from(existing.record).toString('hex') !== join.genesisRecordHex
      )
        return yield* Effect.fail({ code: 'conflict' })
    })
  let current = yield* withOwner((owner) =>
    Effect.gen(function* () {
      yield* verifyOwnerScope(owner)
      const { bootstrap, host } = owner
      const existing = yield* Effect.result(bootstrap.creationFor(workspaceId))
      if (Result.isSuccess(existing)) {
        if (
          existing.success.genesisHash !== genesisHash ||
          Buffer.from(existing.success.record).toString('hex') !== join.genesisRecordHex
        )
          return yield* Effect.fail({ code: 'conflict' })
      } else {
        const error = existing.failure
        if (
          !(
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 'missing-binding'
          )
        )
          return yield* Effect.fail(error)
        const offer = {
          version: 1 as const,
          workspaceId,
          genesisHash,
          genesisRecordHex: join.genesisRecordHex,
          endorser: join.endorser,
          membershipId: join.membershipId,
          pairingSessionId: join.pairingSessionId
        }
        if (join.view && bootstrap.acceptPersonalRetained) {
          const exported = yield* Effect.fromResult(exportVerifiedState(join.view))
          yield* bootstrap.prepareRecoveryPersonalJoin(offer, join.view)
          yield* bootstrap.acceptPersonalRetained(
            workspaceId,
            exported,
            join.offset ?? `p1:${workspaceId}:${join.view.length}:0`
          )
        } else {
          yield* bootstrap.prepareRecoveryPersonalJoin(offer, join.pages)
          yield* bootstrap.acceptPersonalHistory(workspaceId, join.pages)
        }
      }
      let opened = yield* host.open(workspaceId)
      if (opened.genesisHash !== genesisHash) return yield* Effect.fail({ code: 'conflict' })
      yield* verifyOpenedDevice(opened)
      for (const page of join.pages) {
        const end = page.startIndex + page.recordsHex.length
        if (end <= opened.length) continue
        if (page.startIndex > opened.length) break
        if (join.view && !verifyPageMatchesView(join.view, page))
          return yield* Effect.fail({ code: 'conflict' })
        const start = Math.max(page.startIndex, opened.length)
        opened = yield* host.ingestLedgerRecords(workspaceId, {
          ...page,
          startIndex: start,
          recordsHex: page.recordsHex.slice(start - page.startIndex)
        })
      }
      return opened
    })
  )
  if (join.view && current.length < join.view.length && join.fetchHistory) {
    let cursor: string | undefined
    let expectedStart: number | undefined
    while (current.length < join.view.length) {
      const page = yield* cursor
        ? join.fetchHistory({ cursor })
        : join.fetchHistory({ fromIndex: current.length, limit: 129 })
      if (expectedStart !== undefined && page.startIndex !== expectedStart) {
        return yield* Effect.fail({ code: 'conflict' })
      }
      expectedStart = page.startIndex + page.recordsHex.length
      if (expectedStart > page.checkpoint.length) {
        return yield* Effect.fail({ code: 'conflict' })
      }
      if (expectedStart > current.length) {
        if (page.startIndex > current.length) return yield* Effect.fail({ code: 'conflict' })
        if (!verifyPageMatchesView(join.view, page)) return yield* Effect.fail({ code: 'conflict' })
        const previousPin = { length: current.length, headHash: current.headHash }
        current = yield* withOwner((owner) =>
          Effect.gen(function* () {
            yield* verifyOwnerScope(owner)
            const { bootstrap, host } = owner
            yield* verifyBinding(bootstrap)
            const latest = yield* host.open(workspaceId)
            if (latest.genesisHash !== genesisHash) return yield* Effect.fail({ code: 'conflict' })
            yield* verifyOpenedDevice(latest)
            if (latest.length !== previousPin.length || latest.headHash !== previousPin.headHash) {
              if (latest.length >= expectedStart!) return latest
              if (page.startIndex > latest.length) return yield* Effect.fail({ code: 'conflict' })
            }
            const start = Math.max(page.startIndex, latest.length)
            return yield* host.ingestLedgerRecords(workspaceId, {
              ...page,
              startIndex: start,
              recordsHex: page.recordsHex.slice(start - page.startIndex)
            })
          })
        )
      }
      if (!page.nextCursor) break
      if (!page.recordsHex.length || page.nextCursor === cursor)
        return yield* Effect.fail({ code: 'conflict' })
      cursor = page.nextCursor
    }
  }
  yield* withOwner((owner) =>
    Effect.gen(function* () {
      yield* verifyOwnerScope(owner)
      const { bootstrap, host } = owner
      yield* verifyBinding(bootstrap)
      const latest = yield* host.open(workspaceId)
      if (latest.genesisHash !== genesisHash) return yield* Effect.fail({ code: 'conflict' })
      yield* verifyOpenedDevice(latest)
      if (join.view) {
        if (latest.length < join.view.length) return yield* Effect.fail({ code: 'conflict' })
        if (host.hasVerifiedTip) {
          const matched = yield* host.hasVerifiedTip(workspaceId, {
            head: join.view.head,
            length: join.view.length
          })
          if (!matched) return yield* Effect.fail({ code: 'conflict' })
        } else if (
          latest.length === join.view.length &&
          latest.headHash !== Buffer.from(join.view.head.toBytes()).toString('hex')
        ) {
          return yield* Effect.fail({ code: 'conflict' })
        }
      }
      yield* host.installRecoveredKeys(workspaceId, join.recovered)
    })
  )
})
