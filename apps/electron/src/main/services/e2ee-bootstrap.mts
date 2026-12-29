import { rm } from 'node:fs/promises'
import { rememberDesktopE2eeFailure } from './e2ee-diagnostics.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { makeDesktopPersonalJoins, type PersonalPairingOffer } from './e2ee-personal-pairing.mjs'
import { sqliteLedgerPinStore } from '@lody/e2ee-core/adapters/node-sqlite'
import { makeDesktopMemberJoins, verifyMemberHistory } from './e2ee-member-join.mjs'
import type { E2eeMemberOffer, E2eeWorkspaceHistoryPage } from '@lody/cloud-api'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Data, Effect, Exit, Layer, Result, Semaphore } from 'effect'
import { InstalledEpochKeys, VerifiedLedger, verifyRetainedWorkspaceGenesis } from '@lody/e2ee-core'
import {
  accountUserId,
  Bytes,
  decodeRecord,
  deviceIdOf,
  deviceIdHex,
  historicalDeviceIdentity,
  hasVerifiedTip,
  hashRecordBytes,
  signGenesisRecord,
  verifyLedgerEffect,
  type LedgerView,
  type RetainedLedgerState
} from '@lody/e2ee-core/protocol'
import {
  InstalledKeyStore,
  LedgerPinStore,
  LedgerViewSource,
  LocalStoreError,
  WorkspaceScope
} from '@lody/e2ee-core/services'
import {
  desktopE2eePorts,
  type DesktopE2eeCustody,
  type DesktopE2eeDevice
} from '../e2ee-custody.mjs'

/** The deviceId that ledger records name this device by (formats-v1 §3.2). */
const ledgerDeviceId = (device: { readonly deviceId: Uint8Array }) =>
  Result.getOrThrow(Bytes.deviceId(device.deviceId))

export interface AccountIdentityPin {
  workspaceId: string
  genesisHash: string
  genesisRecordHex: string
  membershipId: string
  history?: readonly E2eeWorkspaceHistoryPage[]
  verifiedView?: LedgerView
}
export interface AccountReplacement {
  prior: string
  deviceId: string
}
export type AccountApproval =
  | { pages: readonly E2eeWorkspaceHistoryPage[] }
  | { joined: import('@lody/e2ee-core').LedgerJoin }

/** Immutable public intent. A retry must supply exactly the original values. */
export interface DesktopE2eeCreationIntent {
  readonly accountId: string
  readonly requestId: string
  readonly name: string
  readonly slug: string
}

/** Public signed material only; safe to send to the authenticated creation endpoint. */
export interface PreparedDesktopE2eeCreation extends DesktopE2eeCreationIntent {
  readonly genesisRecordHex: string
  readonly genesisHashHex: string
  readonly deviceCredentialHash: string
}

export class DesktopE2eeBootstrapError extends Data.TaggedError('DesktopE2eeBootstrapError')<{
  readonly code:
    | 'invalid-input'
    | 'conflict'
    | 'busy'
    | 'incomplete-local'
    | 'corrupt'
    | 'storage'
    | 'closed'
    | 'missing-binding'
    | 'credential-required'
}> {}

const fail = (code: DesktopE2eeBootstrapError['code']) => new DesktopE2eeBootstrapError({ code })
const applicationId = 0x4c454243
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
function storageFailure(cause: unknown) {
  if (cause instanceof DesktopE2eeBootstrapError) return cause
  const error = cause as { code?: string; errcode?: number } | null
  const sqliteCode = typeof error?.errcode === 'number' ? error.errcode & 0xff : undefined
  return fail(
    sqliteCode === 11 ||
      sqliteCode === 26 ||
      error?.code === 'SQLITE_CORRUPT' ||
      error?.code === 'SQLITE_NOTADB'
      ? 'corrupt'
      : 'storage'
  )
}

function sql<A>(work: () => A) {
  return Effect.try({
    try: work,
    catch: (cause) => {
      rememberDesktopE2eeFailure('bootstrap-storage', cause)
      return storageFailure(cause)
    }
  })
}
function io<A>(work: () => Promise<A>) {
  return Effect.tryPromise({
    try: work,
    catch: (cause) => {
      rememberDesktopE2eeFailure('bootstrap-storage', cause)
      return storageFailure(cause)
    }
  })
}

/** Also validated at IPC; kept here for non-renderer host callers. No normalization on retry. */
export function validateDesktopE2eeCreationIntent(input: DesktopE2eeCreationIntent): void {
  if (
    !input ||
    typeof input.accountId !== 'string' ||
    !input.accountId.length ||
    input.accountId.length > 256 ||
    typeof input.requestId !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(input.requestId) ||
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 200 ||
    typeof input.slug !== 'string' ||
    !/^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/.test(input.slug)
  ) {
    throw fail('invalid-input')
  }
}

async function openOwnedDatabase(path: string, busyTimeoutMs: number) {
  try {
    const file = await open(path, 'wx', 0o600)
    await file.close()
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = await file.stat()
    if (!info.isFile()) throw fail('corrupt')
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      try {
        await file.chmod(0o600)
      } catch (cause) {
        rememberDesktopE2eeFailure('bootstrap-permissions', cause)
      }
    }
  } finally {
    await file.close()
  }
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; PRAGMA synchronous=FULL`)
  } catch (cause) {
    db.close()
    if ((cause as { errcode?: number }).errcode === 5) throw fail('busy')
    throw cause
  }
  return db
}

type CreationRow = {
  name: string
  slug: string
  record: Uint8Array | null
  epoch_blob: Uint8Array | null
  ready: number
}

/**
 * Account-scoped local creation journal. It owns SQLite handles, borrows custody,
 * and performs no network I/O. The OS SQLite mutex survives neither process exit
 * nor a crash; no PID/age-based lock takeover is used.
 *
 * Original signed bytes are committed before retaining keys. If a crash leaves
 * an incomplete key set, reopening refuses publication and retains every original;
 * it never generates a replacement identity or key for that signed genesis.
 */
export const makeDesktopE2eeBootstrap = Effect.fn('DesktopE2eeBootstrap.open')(function* (options: {
  readonly directory: string
  readonly accountId: string
  readonly custody: DesktopE2eeCustody
}) {
  if (!isAbsolute(options.directory) || !options.accountId) return yield* fail('invalid-input')
  const { directory, accountId, custody } = options
  yield* io(async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail('corrupt')
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      try {
        await chmod(directory, 0o700)
      } catch (cause) {
        rememberDesktopE2eeFailure('bootstrap-permissions', cause)
      }
    }
  })
  const mutex = yield* Effect.acquireRelease(
    io(() => openOwnedDatabase(join(directory, 'creation-mutex.sqlite'), 100)),
    (resource) => Effect.sync(() => resource.close())
  )
  const db = yield* Effect.acquireRelease(
    io(() => openOwnedDatabase(join(directory, 'creations.sqlite'), 5000)),
    (resource) => Effect.sync(() => resource.close())
  )
  const serial = yield* Semaphore.make(1)
  let closed = false
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true
    })
  )

  const lock = sql(() => {
    if (closed) throw fail('closed')
    try {
      mutex.exec('BEGIN EXCLUSIVE')
    } catch {
      throw fail('busy')
    }
  })
  const withLock = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    serial.withPermit(
      Effect.uninterruptible(
        Effect.acquireUseRelease(
          lock,
          () => work,
          () => sql(() => mutex.exec('ROLLBACK')).pipe(Effect.orDie)
        )
      )
    )
  yield* withLock(
    sql(() => {
      const version = db.prepare('PRAGMA user_version').get()?.user_version
      const id = db.prepare('PRAGMA application_id').get()?.application_id
      if (version === 0 && id === 0) {
        if (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get())
          throw fail('corrupt')
        db.exec('BEGIN IMMEDIATE')
        try {
          db.exec(`CREATE TABLE metadata(account_id TEXT NOT NULL);
          CREATE TABLE creations(request_id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL,
          record BLOB, epoch_blob BLOB, ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1)));
          PRAGMA application_id=${applicationId}; PRAGMA user_version=1`)
          db.prepare('INSERT INTO metadata(account_id) VALUES(?)').run(accountId)
          db.exec('COMMIT')
        } catch (cause) {
          db.exec('ROLLBACK')
          throw cause
        }
      } else if (version !== 1 || id !== applicationId) throw fail('corrupt')
      db.exec(
        'CREATE TABLE IF NOT EXISTS removed_workspaces(workspace_id TEXT PRIMARY KEY,genesis TEXT NOT NULL,signing_key TEXT NOT NULL); CREATE TABLE IF NOT EXISTS revoked_devices(workspace_id TEXT PRIMARY KEY,genesis TEXT NOT NULL,signing_key TEXT NOT NULL); CREATE TABLE IF NOT EXISTS workspace_bindings(workspace_id TEXT PRIMARY KEY, genesis TEXT UNIQUE NOT NULL, request_id TEXT NOT NULL); CREATE TABLE IF NOT EXISTS creation_credentials(request_id TEXT PRIMARY KEY, credential_hash TEXT)'
      )
      db.exec(`CREATE TABLE IF NOT EXISTS account_successors(
        workspace_id TEXT NOT NULL,genesis TEXT NOT NULL,prior TEXT NOT NULL,device_id TEXT NOT NULL,
        approved INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(workspace_id,prior));
        CREATE TABLE IF NOT EXISTS archived_personal_joins(
        workspace_id TEXT NOT NULL,prior TEXT NOT NULL,pin TEXT NOT NULL,request_hex TEXT,
        invitation_hex TEXT,history TEXT,origin BLOB,PRIMARY KEY(workspace_id,prior,pin))`)
      if (
        db.prepare('SELECT account_id FROM metadata').all().length !== 1 ||
        db.prepare('SELECT account_id FROM metadata').get()?.account_id !== accountId
      )
        throw fail('corrupt')
    })
  )

  const ledgerUserId = Effect.mapError(Effect.fromResult(accountUserId(accountId)), () =>
    fail('invalid-input')
  )

  const journals = (store: DesktopE2eeCustody) => ({
    custody: store,
    joins: makeDesktopPersonalJoins({ db, custody: store }),
    memberJoins: makeDesktopMemberJoins({ db, custody: store })
  })
  const initial = yield* withLock(sql(() => journals(custody)))
  const { joins, memberJoins } = initial
  const successors = new Map<string, typeof initial>()
  const successor = Effect.fnUntraced(function* (prior: string) {
    const cached = successors.get(prior)
    if (cached) return cached
    const store = yield* custody.successor(prior)
    const result = yield* sql(() => journals(store))
    successors.set(prior, result)
    return result
  })
  // Only a committed approval selects a different custody slot. Pending files
  // never participate in an ordinary open, recovery, or credential lookup.
  const active = Effect.fnUntraced(function* (workspaceId: string) {
    const prior = yield* sql(
      () =>
        db
          .prepare(
            'SELECT prior FROM account_successors WHERE workspace_id=? AND approved=1 ORDER BY rowid DESC LIMIT 1'
          )
          .get(workspaceId)?.prior
    )
    return prior === undefined
      ? { ...initial, prior: null }
      : { ...(yield* successor(String(prior))), prior: String(prior) }
  })
  type ActiveDevice = Effect.Success<ReturnType<typeof active>>
  const withActive = <A extends unknown>(
    workspaceId: string,
    work: (device: ActiveDevice) => Effect.Effect<A, unknown>
  ) => withLock(Effect.flatMap(active(workspaceId), work))
  const load = (requestId: string) => {
    const value = db
      .prepare('SELECT name,slug,record,epoch_blob,ready FROM creations WHERE request_id=?')
      .get(requestId)
    if (!value) return null
    if (
      typeof value.name !== 'string' ||
      typeof value.slug !== 'string' ||
      (value.record !== null &&
        (!(value.record instanceof Uint8Array) || value.record.length > 8192)) ||
      (value.epoch_blob !== null &&
        (!(value.epoch_blob instanceof Uint8Array) || value.epoch_blob.length > 8192)) ||
      (value.ready !== 0 && value.ready !== 1) ||
      (value.ready === 1 && (!value.record || !value.epoch_blob))
    )
      throw fail('corrupt')
    return value as CreationRow
  }

  const credentialForCreation = Effect.fnUntraced(function* (
    requestId: string,
    genesis: Bytes.GenesisHash,
    device: DesktopE2eeDevice
  ) {
    const state = yield* sql(() =>
      db
        .prepare('SELECT credential_hash FROM creation_credentials WHERE request_id=?')
        .get(requestId)
    )
    if (!state) return yield* fail('credential-required')
    const credential =
      state.credential_hash === null
        ? (yield* custody.prepareDeviceCredential(genesis, device.deviceId)).credential
        : yield* custody.deviceCredential(genesis, device.deviceId)
    const credentialBytes = Buffer.from(credential, 'hex')
    let hash: string
    try {
      hash = createHash('sha256').update(credentialBytes).digest('hex')
    } finally {
      credentialBytes.fill(0)
    }
    if (state.credential_hash !== null && state.credential_hash !== hash)
      return yield* fail('corrupt')
    yield* sql(() =>
      db
        .prepare(
          'UPDATE creation_credentials SET credential_hash=? WHERE request_id=? AND credential_hash IS NULL'
        )
        .run(hash, requestId)
    )
    return hash
  })

  const retained = Effect.fn('DesktopE2eeBootstrap.verifyRetained')(function* (
    requestId: string,
    record: Uint8Array,
    device: DesktopE2eeDevice,
    initialKey?: Bytes.EpochKey
  ) {
    const decoded = yield* Effect.fromResult(decodeRecord(record))
    if (
      decoded.body.type !== 'genesis' ||
      !decoded.body.signer.equals(ledgerDeviceId(device)) ||
      hex(deviceIdOf(decoded.body.keyBundle)) !== hex(device.deviceId)
    )
      return yield* fail('corrupt')
    const genesis = yield* Effect.fromResult(Bytes.genesisHash(hashRecordBytes(record).toBytes()))
    const view = yield* verifyLedgerEffect({
      anchor: genesis,
      records: [record],
      checkpoint: { head: hashRecordBytes(record), length: 1 }
    })
    function storeSql<A>(work: () => A) {
      return sql(work).pipe(
        Effect.mapError(
          () => new LocalStoreError({ store: 'InstalledKeyStore', reason: 'storage' })
        )
      )
    }
    const ports = Layer.mergeAll(
      desktopE2eePorts(custody, device),
      Layer.succeed(WorkspaceScope, { genesis }),
      Layer.succeed(LedgerViewSource, { current: () => Effect.succeed(view) }),
      // The immutable retained genesis is also this bootstrap-only store's durable pin.
      Layer.succeed(LedgerPinStore, {
        read: () => Effect.succeed({ head: view.head, length: 1 }),
        write: (pin) =>
          pin.length === 1 && pin.head.equals(view.head)
            ? Effect.void
            : Effect.fail(new LocalStoreError({ store: 'LedgerPinStore', reason: 'corrupt' })),
        upgradeRequired: {
          read: () => Effect.succeed(null),
          record: () =>
            Effect.fail(new LocalStoreError({ store: 'LedgerPinStore', reason: 'corrupt' })),
          clear: () => Effect.void
        }
      }),
      Layer.succeed(InstalledKeyStore, {
        load: (epoch) =>
          storeSql(() => {
            if (epoch !== 0) throw fail('invalid-input')
            return load(requestId)?.epoch_blob ?? null
          }),
        insertIfAbsent: (epoch, blob) =>
          storeSql(() => {
            if (epoch !== 0) throw fail('invalid-input')
            db.prepare(
              'UPDATE creations SET epoch_blob=? WHERE request_id=? AND epoch_blob IS NULL'
            ).run(blob, requestId)
          }),
        // Bootstrap never repairs an unreadable original with a freshly generated key.
        replace: () =>
          Effect.fail(new LocalStoreError({ store: 'InstalledKeyStore', reason: 'corrupt' }))
      })
    )
    const verified = VerifiedLedger.layer.pipe(Layer.provideMerge(ports))
    const installed = InstalledEpochKeys.layer.pipe(Layer.provide(verified))
    yield* Effect.gen(function* () {
      const keys = yield* InstalledEpochKeys
      if (initialKey) yield* keys.saveAndReload(0, initialKey)
      yield* verifyRetainedWorkspaceGenesis({
        genesis,
        record,
        signer: ledgerDeviceId(device),
        installed: keys
      })
    }).pipe(Effect.provide(installed))
    return genesis
  })

  const prepare = Effect.fn('DesktopE2eeBootstrap.prepareCreation')(function* (
    input: DesktopE2eeCreationIntent
  ) {
    yield* sql(() => {
      validateDesktopE2eeCreationIntent(input)
      if (input.accountId !== accountId) throw fail('invalid-input')
    })
    const intent = Object.freeze({
      accountId,
      requestId: input.requestId,
      name: input.name,
      slug: input.slug
    })
    let row = yield* sql(() => load(intent.requestId))
    if (row && (row.name !== intent.name || row.slug !== intent.slug))
      return yield* fail('conflict')
    if (!row) {
      yield* sql(() => {
        db.exec('BEGIN IMMEDIATE')
        try {
          db.prepare('INSERT INTO creations(request_id,name,slug) VALUES(?,?,?)').run(
            intent.requestId,
            intent.name,
            intent.slug
          )
          db.prepare(
            'INSERT INTO creation_credentials(request_id,credential_hash) VALUES(?,NULL)'
          ).run(intent.requestId)
          db.exec('COMMIT')
        } catch (cause) {
          db.exec('ROLLBACK')
          throw cause
        }
      })
      row = yield* sql(() => load(intent.requestId))
    }
    if (
      !(yield* sql(() =>
        db
          .prepare('SELECT request_id FROM creation_credentials WHERE request_id=?')
          .get(intent.requestId)
      ))
    )
      return yield* fail('credential-required')
    let record = row!.record
    if (!record) {
      const userId = yield* ledgerUserId
      yield* Effect.acquireUseRelease(
        custody.prepareDevice(),
        (prepared) =>
          Effect.gen(function* () {
            const raw = randomBytes(32)
            const initialKey = Result.getOrThrow(Bytes.epochKey(raw))
            raw.fill(0)
            const signed = yield* signGenesisRecord({
              signer: prepared.ledgerSigner,
              initialKey,
              userId,
              membershipId: Result.getOrThrow(Bytes.membershipId(randomBytes(16)))
            })
            // Write-ahead identity: retries can locate every retained private original.
            yield* sql(() =>
              db
                .prepare('UPDATE creations SET record=? WHERE request_id=? AND record IS NULL')
                .run(signed.record, intent.requestId)
            )
            record = yield* sql(() => load(intent.requestId)!.record!)
            const device = yield* custody.retainDevice(signed.genesis, prepared)
            yield* retained(intent.requestId, record, device, initialKey)
          }),
        (prepared) => custody.discardDevice(prepared)
      )
    }
    const original = record!
    const parsed = yield* Effect.fromResult(decodeRecord(original))
    if (parsed.body.type !== 'genesis') return yield* fail('corrupt')
    const genesis = yield* Effect.fromResult(Bytes.genesisHash(hashRecordBytes(original).toBytes()))
    // Always reopen native private handles and the actual installed key, even for ready retries.
    const deviceCredentialHash = yield* Effect.gen(function* () {
      const device = yield* custody.openDevice(genesis)
      yield* retained(intent.requestId, original, device)
      return yield* credentialForCreation(intent.requestId, genesis, device)
    }).pipe(Effect.mapError(() => fail(row!.ready === 1 ? 'corrupt' : 'incomplete-local')))
    yield* sql(() => {
      db.prepare('UPDATE creations SET ready=1 WHERE request_id=?').run(intent.requestId)
      const actual = load(intent.requestId)
      if (actual?.ready !== 1 || !actual.record || hex(actual.record) !== hex(original))
        throw fail('corrupt')
    })
    return Object.freeze({
      ...intent,
      genesisRecordHex: hex(original),
      genesisHashHex: hex(genesis.toBytes()),
      deviceCredentialHash
    })
  })
  const recordCreated = (input: { workspaceId: string; genesisHash: string; requestId?: string }) =>
    withLock(
      sql(() => {
        if (
          !input ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(input.workspaceId) ||
          !/^[0-9a-f]{64}$/.test(input.genesisHash)
        )
          throw fail('invalid-input')
        const bound = db
          .prepare('SELECT genesis,request_id FROM workspace_bindings WHERE workspace_id=?')
          .get(input.workspaceId)
        if (
          bound &&
          (bound.genesis !== input.genesisHash ||
            (input.requestId !== undefined && bound.request_id !== input.requestId))
        )
          throw fail('conflict')
        const ids = input.requestId
          ? [{ request_id: input.requestId }]
          : db.prepare('SELECT request_id FROM creations WHERE ready=1').all()
        const found = ids.find((item) => {
          const row = load(String(item.request_id))
          return (
            row?.ready === 1 &&
            row.record &&
            hex(hashRecordBytes(row.record).toBytes()) === input.genesisHash
          )
        })
        if (!found) throw fail('missing-binding')
        db.prepare(
          'INSERT OR IGNORE INTO workspace_bindings(workspace_id,genesis,request_id) VALUES(?,?,?)'
        ).run(input.workspaceId, input.genesisHash, String(found.request_id))
        const actual = db
          .prepare('SELECT genesis,request_id FROM workspace_bindings WHERE workspace_id=?')
          .get(input.workspaceId)
        if (actual?.genesis !== input.genesisHash || actual.request_id !== found.request_id)
          throw fail('conflict')
      })
    )
  const readCreation = (workspaceId: string) =>
    Effect.gen(function* () {
      const creation = yield* sql(() => {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId)) throw fail('invalid-input')
        const bound = db
          .prepare('SELECT genesis,request_id FROM workspace_bindings WHERE workspace_id=?')
          .get(workspaceId)
        if (!bound) return null
        const row = load(String(bound.request_id))
        if (
          !row?.ready ||
          !row.record ||
          !row.epoch_blob ||
          hex(hashRecordBytes(row.record).toBytes()) !== bound.genesis
        )
          throw fail('corrupt')
        return {
          genesisHash: String(bound.genesis),
          record: new Uint8Array(row.record),
          epochBlob: new Uint8Array(row.epoch_blob)
        }
      })
      const selected = yield* active(workspaceId)
      if (
        selected.prior &&
        (yield* sql(() =>
          db.prepare('SELECT 1 FROM personal_joins WHERE workspace_id=?').get(workspaceId)
        ))
      )
        return yield* selected.joins.origin(workspaceId)
      return (
        creation ??
        ((yield* selected.memberJoins.has(workspaceId))
          ? yield* selected.memberJoins.origin(workspaceId)
          : yield* selected.joins.origin(workspaceId))
      )
    })
  const creationFor = (workspaceId: string) => withLock(readCreation(workspaceId))
  const removedRow = (workspaceId: string) =>
    db
      .prepare('SELECT genesis,signing_key FROM removed_workspaces WHERE workspace_id=?')
      .get(workspaceId) as { genesis: string; signing_key: string } | undefined
  // Additive reason row for the same exact receipt; absent means whole-member removal.
  const removedReason = (workspaceId: string): 'member_removed' | 'device_revoked' | null => {
    const row = removedRow(workspaceId)
    if (!row) return null
    const revoked = db
      .prepare('SELECT genesis,signing_key FROM revoked_devices WHERE workspace_id=?')
      .get(workspaceId) as { genesis: string; signing_key: string } | undefined
    return revoked?.genesis === row.genesis && revoked.signing_key === row.signing_key
      ? 'device_revoked'
      : 'member_removed'
  }
  const eraseRemoved = Effect.fnUntraced(function* (workspaceId: string) {
    const row = yield* sql(() => removedRow(workspaceId))
    if (!row) return false
    const genesis = yield* Effect.fromResult(Bytes.genesisHash(Buffer.from(row.genesis, 'hex')))
    const key = yield* Effect.fromResult(
      Bytes.signingPublicKey(Buffer.from(row.signing_key, 'hex'))
    )
    const { custody } = yield* active(workspaceId)
    if (!(yield* custody.forgetDevice(genesis, key, 'personal'))) return false
    yield* Effect.tryPromise({
      try: () => rm(join(directory, 'workspaces', workspaceId), { recursive: true, force: true }),
      catch: () => fail('storage')
    })
    yield* sql(() => {
      const binding = db
        .prepare('SELECT request_id FROM workspace_bindings WHERE workspace_id=? AND genesis=?')
        .get(workspaceId, row.genesis)
      db.exec('BEGIN IMMEDIATE')
      try {
        if (binding) {
          db.prepare('DELETE FROM creation_credentials WHERE request_id=?').run(
            binding.request_id as string
          )
          db.prepare('DELETE FROM creations WHERE request_id=?').run(binding.request_id as string)
          db.prepare('DELETE FROM workspace_bindings WHERE workspace_id=? AND genesis=?').run(
            workspaceId,
            row.genesis
          )
        }
        db.prepare('DELETE FROM personal_joins WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM retired_personal_joins WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM personal_join_histories WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM personal_join_checkpoints WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM member_joins WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM member_join_checkpoints WHERE workspace_id=?').run(workspaceId)
        db.exec('COMMIT')
      } catch (cause) {
        db.exec('ROLLBACK')
        throw cause
      }
    })
    return true
  })
  const recordRemovedWorkspace = Effect.fnUntraced(function* (input: {
    workspaceId: string
    genesisHash: string
    signingPublicKey: string
    credential: string
    /** Exact authenticated reason; device revocation is scoped to this device's identity. */
    reason?: 'member_removed' | 'device_revoked'
  }) {
    // This is private host plumbing. Only the authenticated cloud removal result calls it.
    const creation = yield* creationFor(input.workspaceId)
    if (creation.genesisHash !== input.genesisHash) return false
    return yield* withLock(
      Effect.gen(function* () {
        const genesis = yield* Effect.fromResult(
          Bytes.genesisHash(Buffer.from(input.genesisHash, 'hex'))
        )
        const { custody } = yield* active(input.workspaceId)
        const current = yield* custody.openDevice(genesis)
        if (Buffer.from(current.publicKey.toBytes()).toString('hex') !== input.signingPublicKey)
          return false
        if ((yield* custody.deviceCredential(genesis, current.deviceId)) !== input.credential)
          return false
        yield* sql(() => {
          const prior = removedRow(input.workspaceId)
          if (
            prior &&
            (prior.genesis !== input.genesisHash || prior.signing_key !== input.signingPublicKey)
          )
            throw fail('conflict')
          db.exec('BEGIN IMMEDIATE')
          try {
            db.prepare(
              'INSERT OR IGNORE INTO removed_workspaces(workspace_id,genesis,signing_key) VALUES(?,?,?)'
            ).run(input.workspaceId, input.genesisHash, input.signingPublicKey)
            // The first authenticated reason for this exact device is retained.
            if (!prior && input.reason === 'device_revoked')
              db.prepare(
                'INSERT OR REPLACE INTO revoked_devices(workspace_id,genesis,signing_key) VALUES(?,?,?)'
              ).run(input.workspaceId, input.genesisHash, input.signingPublicKey)
            db.exec('COMMIT')
          } catch (cause) {
            db.exec('ROLLBACK')
            throw cause
          }
        })
        return true
      })
    )
  })
  const forgetRemovedWorkspace = Effect.fnUntraced(function* (
    input: Parameters<typeof recordRemovedWorkspace>[0]
  ) {
    const prior = yield* sql(() => removedRow(input.workspaceId))
    if (!prior && !(yield* recordRemovedWorkspace(input))) return false
    if (
      prior &&
      (prior.genesis !== input.genesisHash || prior.signing_key !== input.signingPublicKey)
    )
      return false
    return yield* withLock(eraseRemoved(input.workspaceId))
  })
  const clearRemovalReceipt = (workspaceId: string, genesis: string, signingKey: string) => {
    db.prepare(
      'DELETE FROM removed_workspaces WHERE workspace_id=? AND genesis=? AND signing_key=?'
    ).run(workspaceId, genesis, signingKey)
    db.prepare(
      'DELETE FROM revoked_devices WHERE workspace_id=? AND genesis=? AND signing_key=?'
    ).run(workspaceId, genesis, signingKey)
  }
  const acceptJoin = (
    workspaceId: string,
    accept: (device: ActiveDevice) => Effect.Effect<void, unknown>,
    installedOrigin: (device: ActiveDevice) => Effect.Effect<{ genesisHash: string }, unknown>
  ) =>
    withLock(
      Effect.gen(function* () {
        const selected = yield* active(workspaceId)
        yield* accept(selected)
        // The origin verifies the admission and binds it to the actual retained device.
        const origin = yield* installedOrigin(selected)
        const genesis = yield* Effect.fromResult(
          Bytes.genesisHash(Buffer.from(origin.genesisHash, 'hex'))
        )
        const device = yield* selected.custody.openDevice(genesis)
        yield* sql(() => {
          const previous = removedRow(workspaceId)
          if (
            previous?.genesis === origin.genesisHash &&
            previous.signing_key !== hex(device.publicKey.toBytes())
          ) {
            clearRemovalReceipt(workspaceId, previous.genesis, previous.signing_key)
          }
        })
      })
    )
  const checkLoss = Effect.fnUntraced(function* (
    workspaceId: string,
    view: LedgerView,
    membershipId: string,
    device: DesktopE2eeDevice
  ) {
    const user = yield* ledgerUserId
    const id = ledgerDeviceId(device)
    const historical = yield* Effect.fromResult(historicalDeviceIdentity(view, id))
    if (
      historical.kind !== 'personal' ||
      !historical.actor.equals(user) ||
      hex(historical.memberInstance.toBytes()) !== membershipId ||
      !view.inspectState().members.get(membershipId)?.userId.equals(user) ||
      view.classifyDevice?.(deviceIdHex(id)) !== 'revoked'
    )
      return yield* fail('conflict')
    // Carry the old workspace's rollback floor across the device change.
    const point = yield* Effect.gen(function* () {
      const pins = yield* LedgerPinStore
      return yield* pins.read()
    }).pipe(
      Effect.provide(
        sqliteLedgerPinStore({
          path: join(directory, 'workspaces', workspaceId, 'ledger-pin.sqlite'),
          mode: 'open'
        }).pipe(Layer.provide(Layer.succeed(WorkspaceScope, { genesis: view.genesis })))
      )
    )
    if (point && !(yield* Effect.fromResult(hasVerifiedTip(view, point))))
      return yield* fail('conflict')
  })

  const accountIdentity = Effect.fnUntraced(function* (pin: AccountIdentityPin) {
    const { workspaceId, genesisHash, membershipId } = pin
    const current = yield* active(workspaceId)
    const retained = yield* Effect.result(readCreation(workspaceId))
    if (Result.isFailure(retained)) {
      if (
        !(
          retained.failure &&
          typeof retained.failure === 'object' &&
          'code' in retained.failure &&
          retained.failure.code === 'missing-binding'
        )
      )
        return yield* Effect.fail(retained.failure)
      return yield* current.joins.accountIdentity(pin)
    }
    if (
      retained.success.genesisHash !== genesisHash ||
      hex(retained.success.record) !== pin.genesisRecordHex
    )
      return yield* fail('conflict')
    const view =
      pin.verifiedView ?? (pin.history ? yield* verifyMemberHistory(pin, pin.history) : undefined)
    if (!view || hex(view.genesis.toBytes()) !== genesisHash) return yield* fail('conflict')
    const old = yield* current.custody.openDevice(view.genesis)
    if (view.classifyDevice?.(deviceIdHex(old.deviceId)) !== 'revoked')
      return yield* current.joins.accountIdentity(pin)
    yield* checkLoss(workspaceId, view, membershipId, old)
    const prior = hex(old.deviceId)
    const candidate = yield* successor(prior)
    const pending = yield* sql(() =>
      db
        .prepare(
          'SELECT device_id FROM account_successors WHERE workspace_id=? AND genesis=? AND prior=? AND approved=0'
        )
        .get(workspaceId, genesisHash, prior)
    )
    const next = yield* pending
      ? candidate.custody.openDevice(view.genesis)
      : candidate.custody.createDevice(view.genesis)
    const deviceId = hex(next.deviceId)
    if (pending && pending.device_id !== deviceId) return yield* fail('corrupt')
    if (pending) yield* candidate.custody.deviceCredential(view.genesis, next.deviceId)
    const identity = yield* candidate.joins.accountIdentity(pin)
    if (!pending)
      yield* sql(() =>
        db
          .prepare(
            'INSERT INTO account_successors(workspace_id,genesis,prior,device_id) VALUES(?,?,?,?)'
          )
          .run(workspaceId, genesisHash, prior, deviceId)
      )
    return { ...identity, replacement: { prior, deviceId } }
  })

  const installReplacement = Effect.fnUntraced(function* (
    offer: PersonalPairingOffer,
    replacement: AccountReplacement,
    proof: AccountApproval
  ) {
    const { workspaceId, genesisHash, membershipId } = offer
    const { prior, deviceId } = replacement
    const current = yield* active(workspaceId)
    const view =
      'pages' in proof ? yield* verifyMemberHistory(offer, proof.pages) : proof.joined.view
    if (hex(view.genesis.toBytes()) !== genesisHash) return yield* fail('conflict')
    const old = yield* current.custody.openDevice(view.genesis)
    if (
      hex(old.deviceId) !== prior ||
      (yield* joins.pending(workspaceId)) ||
      (yield* memberJoins.pending(workspaceId))
    )
      return yield* fail('conflict')
    yield* checkLoss(workspaceId, view, membershipId, old)
    const next = yield* successor(prior)
    const device = yield* next.custody.openDevice(view.genesis)
    const admitted = view.inspectState().devices.get(deviceIdHex(device.deviceId))
    if (
      hex(device.deviceId) !== deviceId ||
      admitted?.kind !== 'personal' ||
      hex(admitted.membershipId.toBytes()) !== membershipId
    )
      return yield* fail('conflict')
    const selected = next.joins
    // No network under this transaction. A failed validation or interrupted write
    // leaves the previous origin and pointer intact, and the candidate retryable.
    yield* sql(() => db.exec('BEGIN IMMEDIATE'))
    yield* Effect.gen(function* () {
      yield* sql(() => {
        const changed = db
          .prepare(
            'UPDATE account_successors SET approved=1 WHERE workspace_id=? AND genesis=? AND prior=? AND device_id=? AND approved=0'
          )
          .run(workspaceId, genesisHash, prior, deviceId)
        if (changed.changes !== 1) throw fail('conflict')
        db.prepare(`INSERT INTO archived_personal_joins
          SELECT workspace_id,?,pin,request_hex,invitation_hex,history,origin FROM personal_joins
          LEFT JOIN personal_join_histories USING(workspace_id)
          LEFT JOIN personal_join_checkpoints USING(workspace_id) WHERE workspace_id=?`).run(
          prior,
          workspaceId
        )
        db.prepare(`INSERT INTO archived_personal_joins(workspace_id,prior,pin,request_hex)
          SELECT workspace_id,?,pin,request_hex FROM retired_personal_joins WHERE workspace_id=?`).run(
          prior,
          workspaceId
        )
        db.prepare('DELETE FROM retired_personal_joins WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM personal_joins WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM personal_join_histories WHERE workspace_id=?').run(workspaceId)
        db.prepare('DELETE FROM personal_join_checkpoints WHERE workspace_id=?').run(workspaceId)
      })
      yield* selected.prepare(offer)
      if ('pages' in proof) yield* selected.acceptHistory(workspaceId, proof.pages)
      else yield* selected.acceptCheckpoint(workspaceId, proof.joined)
      yield* sql(() => {
        // Cleanup may have stopped after recording the predecessor's revocation.
        const previous = removedRow(workspaceId)
        if (previous) {
          if (
            previous.genesis !== genesisHash ||
            previous.signing_key !== hex(old.publicKey.toBytes()) ||
            previous.signing_key === hex(device.publicKey.toBytes()) ||
            removedReason(workspaceId) !== 'device_revoked'
          )
            throw fail('conflict')
          clearRemovalReceipt(workspaceId, genesisHash, previous.signing_key)
        }
        db.exec('COMMIT')
      })
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && db.isTransaction
          ? sql(() => db.exec('ROLLBACK')).pipe(Effect.orDie)
          : Effect.void
      )
    )
  })
  return Object.freeze({
    runtimeOrigin: (workspaceId: string) =>
      withActive(workspaceId, ({ prior }) =>
        Effect.map(readCreation(workspaceId), (creation) => ({ creation, prior }))
      ),
    installAccountReplacement: (
      offer: PersonalPairingOffer,
      replacement: AccountReplacement,
      proof: AccountApproval
    ) => withLock(installReplacement(offer, replacement, proof)),
    recordRemovedWorkspace,
    hasRemovedWorkspace: (workspaceId: string) => sql(() => Boolean(removedRow(workspaceId))),
    removedReason: (workspaceId: string) => sql(() => removedReason(workspaceId)),
    forgetRemovedWorkspace,
    resumeRemovedWorkspace: (workspaceId: string) => withLock(eraseRemoved(workspaceId)),
    pendingPersonalJoin: (workspaceId: string) => withLock(joins.pending(workspaceId)),
    pendingMemberJoin: (workspaceId: string) => withLock(memberJoins.pending(workspaceId)),
    retireMemberJoin: (expected: Parameters<typeof memberJoins.retire>[0]) =>
      withLock(memberJoins.retire(expected)),
    prepareMemberJoin: (offer: E2eeMemberOffer) =>
      withActive(offer.workspaceId, ({ memberJoins }) =>
        Effect.flatMap(ledgerUserId, (userId) => memberJoins.prepare(offer, userId))
      ),
    markMemberJoinSubmitted: (workspaceId: string, keyPackageHex: string) =>
      withLock(memberJoins.markSubmitted(workspaceId, keyPackageHex)),
    recordMemberJoinRequestMac: (workspaceId: string, keyPackageHex: string, requestMac: string) =>
      withLock(memberJoins.recordRequestMac(workspaceId, keyPackageHex, requestMac)),
    acceptedMemberJoin: (workspaceId: string) => withLock(memberJoins.accepted(workspaceId)),
    isMemberJoinUpgradeHalted: (workspaceId: string) =>
      withLock(memberJoins.isUpgradeHalted(workspaceId)),
    recordMemberJoinUpgradeHalt: (workspaceId: string) =>
      withLock(memberJoins.recordUpgradeHalt(workspaceId)),
    acceptMemberJoin: (workspaceId: string, pages: readonly E2eeWorkspaceHistoryPage[]) =>
      acceptJoin(
        workspaceId,
        ({ memberJoins }) => memberJoins.accept(workspaceId, pages),
        ({ memberJoins }) => memberJoins.origin(workspaceId)
      ),
    acceptMemberJoinCheckpoint: (
      workspaceId: string,
      joined: import('@lody/e2ee-core').LedgerJoin,
      options?: { readonly requireReplayedAdmission?: boolean }
    ) =>
      acceptJoin(
        workspaceId,
        ({ memberJoins }) => memberJoins.acceptCheckpoint(workspaceId, joined, options),
        ({ memberJoins }) => memberJoins.origin(workspaceId)
      ),
    retirePersonalJoin: (workspaceId: string, pairingSessionId: string) =>
      withLock(joins.retire(workspaceId, pairingSessionId)),
    preparePersonalJoin: (offer: PersonalPairingOffer) =>
      withActive(offer.workspaceId, ({ joins }) => joins.prepare(offer)),
    /** Recovery alone may rebind an unfinished join after verifying this device's admission. Completed anchors remain immutable. */
    prepareRecoveryPersonalJoin: (
      offer: PersonalPairingOffer,
      pagesOrView: readonly E2eeWorkspaceHistoryPage[] | LedgerView
    ) => withActive(offer.workspaceId, ({ joins }) => joins.prepareRecovery(offer, pagesOrView)),
    /** The new device a restore admits through R; see `recoveryIdentity`. */
    recoveryIdentity: (pin: {
      genesisHash: string
      genesisRecordHex: string
      membershipId: string
    }) =>
      withLock(
        Effect.gen(function* () {
          const row = yield* sql(() =>
            db
              .prepare(
                'SELECT prior FROM account_successors WHERE genesis=? AND approved=1 ORDER BY rowid DESC LIMIT 1'
              )
              .get(pin.genesisHash)
          )
          const current = row ? yield* successor(String(row.prior)) : initial
          return yield* current.joins.recoveryIdentity(pin)
        })
      ),
    /** Account-wide pairing identity for one workspace; see `accountIdentity`. */
    accountPairingIdentity: (pin: AccountIdentityPin) => withLock(accountIdentity(pin)),
    acceptPersonalHistory: (workspaceId: string, pages: readonly E2eeWorkspaceHistoryPage[]) =>
      acceptJoin(
        workspaceId,
        ({ joins }) => joins.acceptHistory(workspaceId, pages),
        ({ joins }) => joins.origin(workspaceId)
      ),
    acceptPersonalCheckpoint: (workspaceId: string, joined: import('@lody/e2ee-core').LedgerJoin) =>
      acceptJoin(
        workspaceId,
        ({ joins }) => joins.acceptCheckpoint(workspaceId, joined),
        ({ joins }) => joins.origin(workspaceId)
      ),
    acceptPersonalRetained: (workspaceId: string, state: RetainedLedgerState, offset: string) =>
      acceptJoin(
        workspaceId,
        ({ joins }) => joins.acceptRetained(workspaceId, state, offset),
        ({ joins }) => joins.origin(workspaceId)
      ),
    prepareCreation: (input: DesktopE2eeCreationIntent) => withLock(prepare(input)),
    recordCreated,
    creationFor,
    deviceCredential: (workspaceId: string, genesisHash?: string, purpose?: 'pairing') =>
      withLock(
        Effect.gen(function* () {
          const creation = yield* Effect.result(readCreation(workspaceId))
          let resolvedGenesisHash: string
          let hasBinding = false
          if (Result.isSuccess(creation)) {
            resolvedGenesisHash = creation.success.genesisHash
            hasBinding = true
          } else {
            const isMissingBinding =
              creation.failure !== null &&
              typeof creation.failure === 'object' &&
              'code' in creation.failure &&
              (creation.failure as { code: unknown }).code === 'missing-binding'
            if (!isMissingBinding) return yield* Effect.fail(creation.failure)
            const pending = yield* joins.pending(workspaceId)
            if (pending) {
              resolvedGenesisHash = pending.offer.genesisHash
              hasBinding = true
            } else if (genesisHash) {
              resolvedGenesisHash = genesisHash
            } else {
              return yield* Effect.fail(creation.failure)
            }
          }
          const genesis = yield* Effect.fromResult(
            Bytes.genesisHash(Buffer.from(resolvedGenesisHash, 'hex'))
          )
          const { custody } = yield* active(workspaceId)
          const device = yield* custody
            .openDevice(genesis)
            .pipe(
              Effect.mapError((error): unknown =>
                !hasBinding && error.code === 'identity-lost' ? fail('missing-binding') : error
              )
            )
          // The admission history read can require the credential bound to the
          // new request. Never dispatch the revoked one or use this for content.
          if (purpose === 'pairing') {
            const prior = hex(device.deviceId)
            const pending = yield* sql(() =>
              db
                .prepare(
                  'SELECT device_id FROM account_successors WHERE workspace_id=? AND genesis=? AND prior=? AND approved=0'
                )
                .get(workspaceId, resolvedGenesisHash, prior)
            )
            if (pending) {
              const next = yield* custody.successor(prior)
              return yield* next.deviceCredential(
                genesis,
                Buffer.from(String(pending.device_id), 'hex')
              )
            }
          }
          return yield* custody.deviceCredential(genesis, device.deviceId)
        })
      )
  })
})
