import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Cause, Deferred, Effect } from 'effect'
import { KEY_DELIVERY_RETRY_DELAYS } from '@lody/e2ee-client/account-requester'
import { E2eeDeviceRevokedError, E2eeMemberRemovedError } from './e2ee-cloud-errors.mjs'
import type {
  desktopE2eeCloudClient,
  runDesktopE2eeOperation,
  withDesktopE2eeAccount
} from './e2ee-account-runtime'

/**
 * Desktop member and account-pairing key delivery after an admission commits. Delivery
 * is owned by main, not by a renderer request: one in-flight round per account and
 * workspace, under a main-owned reader; failures keep a public code and are retried by a
 * main-owned due timer (bounded) and by due polls, so no page has to stay open. Approval
 * registers a delivery and returns; it never awaits a round. An account pairing approval
 * may wait, bounded, on `firstPass`: it settles when the first pass covering the request
 * ends (or the slot is dropped), never after a backoff timer.
 */

type Owner = Parameters<Parameters<typeof withDesktopE2eeAccount>[0]>[0]
type Cloud = Awaited<ReturnType<typeof desktopE2eeCloudClient>>
/** An account-bound owner turn for one workspace (`E2eeIpc.memberScope`). */
export type KeyDeliveryScope = <A extends unknown>(
  work: (owner: Owner) => Effect.Effect<A, unknown>,
  create?: boolean
) => Promise<A>

/** Main-owned reader for background member key delivery; renderer webContents ids start at 1. */
export const KEY_DELIVERY_READER = 0
const KEY_DELIVERY_RETAINED = 32
/** Timer-driven retries per slot after its last new request or explicit retry: one per
 * entry of the shared backoff schedule (about 14 min). Polls and explicit retries still
 * work after the bound. */
const KEY_DELIVERY_AUTO_RETRIES = KEY_DELIVERY_RETRY_DELAYS.length
/** The shared backoff: the first retries are short, so a requester waiting for its key is
 * not held back by a transient refusal right after approval; the tail stays at 5 min. */
export const keyDeliveryRetryDelay = (attempts: number) =>
  KEY_DELIVERY_RETRY_DELAYS[Math.min(Math.max(attempts, 1), KEY_DELIVERY_RETRY_DELAYS.length) - 1]!
/** Only permanent causes end delivery from this device: access loss, a missing binding
 * or a restart-required owner. A closed workspace reopens on the next round. */
const TERMINAL_KEY_DELIVERY = new Set([
  'e2ee_member_removed',
  'e2ee_device_revoked',
  'e2ee_missing-binding',
  'e2ee_restart-required'
])
const TERMINAL_KEY_DELIVERY_CODES = new Set(['missing-binding', 'restart-required'])
/** Terminal causes that remain permanent across Desktop restarts (drop persisted state). */
const PERMANENT_KEY_DELIVERY = new Set([
  'e2ee_member_removed',
  'e2ee_device_revoked',
  'e2ee_missing-binding'
])
/** The admission is not in this device's verified ledger yet, so no round targets it. */
const KEY_DELIVERY_NOT_INGESTED = 'e2ee_admission_not_ingested'
/** The delivery round ended by an unexpected exception before recording an outcome. */
const KEY_DELIVERY_INTERRUPTED = 'e2ee_key_delivery_interrupted'
export type MemberKeyDelivery = {
  state: 'pending' | 'delivering' | 'delivered' | 'failed'
  /** deviceId hex from the verified KeyPackage; '' if it could not be decoded. */
  device: string
  code?: string
  attempts: number
  retryAt: number
}
type KeyDeliverySlot = {
  requests: Map<string, MemberKeyDelivery>
  /** Settles when the first pass covering the request ends, or the slot is dropped. */
  firstPasses: Map<string, Deferred.Deferred<void>>
  generation: number | undefined
  /** Active serialized fiber state; `idle`, reentry, and wake-abort share it. */
  active?: {
    readonly promise: Promise<void>
    startedAt: number
    abort: () => void
    waking: boolean
  }
  again: boolean
  timer?: unknown
  autoRetries: number
  /** Set when the slot is dropped: an in-flight round must not open or send. */
  aborted?: boolean
}
/** A key round reports phase failures inside WorkspaceKeyRoundFailure Results, which the
 * account boundary's public projection does not unwrap. Find a terminal cause before it. */
function terminalKeyRoundCause(error: unknown): Error | null {
  const pending: unknown[] = [error]
  for (let visited = 0; pending.length > 0 && visited < 64; visited++) {
    const node = pending.shift()
    if (!node || typeof node !== 'object') continue
    if (node instanceof E2eeMemberRemovedError || node instanceof E2eeDeviceRevokedError)
      return node
    const code = (node as { code?: unknown }).code ?? (node as { reason?: unknown }).reason
    if (typeof code === 'string' && TERMINAL_KEY_DELIVERY_CODES.has(code))
      return Object.assign(new Error(`e2ee_${code}`), { code })
    for (const key of ['cause', 'failure', 'receive', 'distribution', 'reportsAfterSend'])
      pending.push((node as Record<string, unknown>)[key])
  }
  return null
}
/** Log correlation only: a short hash of the request id, never the id, keys or tokens. */
const requestTag = (requestId: string) =>
  createHash('sha256').update(requestId).digest('hex').slice(0, 12)
/** Allow-listed delivery/claim diagnostics for the desktop daily log. */
export const logMemberKeys = (
  event: 'key-delivery' | 'member-claim',
  requestId: string,
  fields: { state?: string; phase?: string; code?: string }
) => console.info(`[E2EE] ${event}`, { request: requestTag(requestId), ...fields })
/** The public view of one delivery: state, and a public code only when it failed. */
export const keyDeliveryView = (requestId: string, delivery: MemberKeyDelivery) => ({
  requestId,
  state: delivery.state,
  ...(delivery.state === 'failed' && delivery.code ? { code: delivery.code } : {})
})

export type PersistedMemberKeyDelivery = {
  requestId: string
  device: string
  state: 'pending' | 'failed'
  code?: string
  attempts: number
  retryAt: number
}
export interface DesktopKeyDeliveryStore {
  list(accountId: string, workspaceId: string): PersistedMemberKeyDelivery[]
  upsert(accountId: string, workspaceId: string, entry: PersistedMemberKeyDelivery): void
  remove(accountId: string, workspaceId: string, requestId: string): void
  removeWorkspace(workspaceId?: string, accountId?: string): void
  close(): void
}
/** SQLite-backed per-account persistence for pending/failed member key deliveries.
 * Holds only public request ids, recipient device ids, state, retry code and backoff metadata. */
export function makeSqliteDesktopKeyDeliveryStore(
  databasePath: (accountId: string) => string
): DesktopKeyDeliveryStore {
  const handles = new Map<string, { accountId: string; db: DatabaseSync }>()
  const open = (accountId: string, create = false): DatabaseSync | null => {
    const path = databasePath(accountId)
    const existing = handles.get(path)
    if (existing) return existing.db
    if (!create && !existsSync(path)) return null
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      const db = new DatabaseSync(path)
      chmodSync(path, 0o600)
      db.exec(
        `CREATE TABLE IF NOT EXISTS key_deliveries (
          account_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          device TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending','failed')),
          code TEXT,
          attempts INTEGER NOT NULL,
          retry_at INTEGER NOT NULL,
          PRIMARY KEY (account_id, workspace_id, request_id)
        )`
      )
      handles.set(path, { accountId, db })
      return db
    } catch {
      return null
    }
  }
  return {
    list(accountId, workspaceId) {
      const db = open(accountId)
      if (!db) return []
      try {
        const rows = db
          .prepare(
            `SELECT request_id, device, state, code, attempts, retry_at
             FROM key_deliveries
             WHERE account_id = ? AND workspace_id = ?`
          )
          .all(accountId, workspaceId) as Array<{
          request_id: unknown
          device: unknown
          state: unknown
          code: unknown
          attempts: unknown
          retry_at: unknown
        }>
        const result: PersistedMemberKeyDelivery[] = []
        for (const row of rows) {
          if (
            typeof row.request_id !== 'string' ||
            typeof row.device !== 'string' ||
            (row.state !== 'pending' && row.state !== 'failed') ||
            typeof row.attempts !== 'number' ||
            !Number.isFinite(row.attempts) ||
            typeof row.retry_at !== 'number' ||
            !Number.isFinite(row.retry_at)
          )
            continue
          result.push({
            requestId: row.request_id,
            device: row.device,
            state: row.state,
            ...(typeof row.code === 'string' && row.state === 'failed' ? { code: row.code } : {}),
            attempts: Math.max(0, Math.trunc(row.attempts)),
            retryAt: row.state === 'pending' ? 0 : row.retry_at
          })
        }
        return result
      } catch {
        return []
      }
    },
    upsert(accountId, workspaceId, entry) {
      const db = open(accountId, true)
      if (!db) return
      try {
        db.prepare(
          `INSERT INTO key_deliveries (account_id, workspace_id, request_id, device, state, code, attempts, retry_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (account_id, workspace_id, request_id) DO UPDATE SET
             device = excluded.device,
             state = excluded.state,
             code = excluded.code,
             attempts = excluded.attempts,
             retry_at = excluded.retry_at`
        ).run(
          accountId,
          workspaceId,
          entry.requestId,
          entry.device,
          entry.state,
          entry.state === 'failed' ? (entry.code ?? null) : null,
          entry.attempts,
          entry.state === 'pending' ? 0 : entry.retryAt
        )
      } catch {
        /* Persistence failures never undo admission or break in-memory retries. */
      }
    },
    remove(accountId, workspaceId, requestId) {
      const db = open(accountId)
      if (!db) return
      try {
        db.prepare(
          `DELETE FROM key_deliveries WHERE account_id = ? AND workspace_id = ? AND request_id = ?`
        ).run(accountId, workspaceId, requestId)
      } catch {
        /* Ignore transient store failures on cleanup. */
      }
    },
    removeWorkspace(workspaceId, accountId) {
      const targets =
        accountId !== undefined
          ? [open(accountId)].filter((db): db is DatabaseSync => db !== null)
          : [...handles.values()].map((entry) => entry.db)
      for (const db of targets) {
        try {
          if (workspaceId !== undefined && accountId !== undefined) {
            db.prepare(`DELETE FROM key_deliveries WHERE account_id = ? AND workspace_id = ?`).run(
              accountId,
              workspaceId
            )
          } else if (workspaceId !== undefined) {
            db.prepare(`DELETE FROM key_deliveries WHERE workspace_id = ?`).run(workspaceId)
          } else if (accountId !== undefined) {
            db.prepare(`DELETE FROM key_deliveries WHERE account_id = ?`).run(accountId)
          } else {
            db.prepare(`DELETE FROM key_deliveries`).run()
          }
        } catch {
          /* Ignore transient store failures on cleanup. */
        }
      }
    },
    close() {
      for (const entry of handles.values()) {
        try {
          entry.db.close()
        } catch {
          /* Ignore already-closed or failing handles on teardown. */
        }
      }
      handles.clear()
    }
  }
}

export interface DesktopKeyDeliveryPorts {
  /** The signed-in account and its login generation; `undefined` when unavailable. */
  identity(): { userId?: string | null; generation: number } | undefined
  now(): number
  timers(): { set(run: () => void, ms: number): unknown; clear(timer: unknown): void }
  /** Retains the latest local diagnostic in main; never crosses IPC. */
  remember(cause: unknown): void
  /** Public reason code of a cause: `e2ee_*` code, terminal access loss, or a fallback. */
  code(cause: unknown): string
  scope(workspaceId: string): KeyDeliveryScope
  cloud: typeof desktopE2eeCloudClient
  run: typeof runDesktopE2eeOperation
  /** Optional durable store so undelivered/failed tasks survive Desktop restarts. */
  store?: DesktopKeyDeliveryStore
}

export function makeDesktopKeyDelivery(ports: DesktopKeyDeliveryPorts) {
  const slots = new Map<string, KeyDeliverySlot>()
  const restartBlocked = new Set<string>()
  const keyOf = (accountId: string, workspaceId: string) => `${accountId}\n${workspaceId}`
  const identity = () => {
    try {
      return ports.identity()
    } catch {
      return undefined
    }
  }
  /** A broken clock makes a retry due at once rather than never. */
  const nowOrZero = () => {
    try {
      return ports.now()
    } catch {
      return 0
    }
  }
  const retryAt = (now: number, attempts: number) => now + keyDeliveryRetryDelay(attempts)
  /** One promise-returning port call as an Effect; its rejection is the raw cause. */
  const promised = <A extends unknown>(work: () => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (cause) => cause })
  const remembering = (cause: unknown) => Effect.sync(() => ports.remember(cause))
  const settleFirstPass = (slot: KeyDeliverySlot, requestId: string) => {
    const pass = slot.firstPasses.get(requestId)
    if (!pass) return
    slot.firstPasses.delete(requestId)
    Deferred.doneUnsafe(pass, Effect.void)
  }

  const persist = (
    accountId: string,
    workspaceId: string,
    requestId: string,
    delivery: MemberKeyDelivery
  ) => {
    const store = ports.store
    if (!store) return
    try {
      if (delivery.state === 'delivered') {
        store.remove(accountId, workspaceId, requestId)
        return
      }
      const state: 'pending' | 'failed' =
        delivery.state === 'delivering' ? 'pending' : delivery.state
      store.upsert(accountId, workspaceId, {
        requestId,
        device: delivery.device,
        state,
        ...(state === 'failed' && delivery.code ? { code: delivery.code } : {}),
        attempts: delivery.attempts,
        retryAt: state === 'pending' ? 0 : delivery.retryAt
      })
    } catch {
      /* Persistence failures never undo admission or break in-memory retries. */
    }
  }
  const hydrateSlot = (accountId: string, workspaceId: string, slot: KeyDeliverySlot) => {
    const store = ports.store
    if (!store) return
    try {
      for (const entry of store.list(accountId, workspaceId)) {
        if (slot.requests.has(entry.requestId)) continue
        slot.requests.set(entry.requestId, {
          state: entry.state,
          device: entry.device,
          ...(entry.state === 'failed' && entry.code ? { code: entry.code } : {}),
          attempts: entry.attempts,
          retryAt: entry.state === 'pending' ? 0 : entry.retryAt
        })
      }
    } catch {
      /* Corrupt or unavailable persistence leaves fresh memory tracking working. */
    }
  }
  const ensureHydrated = (accountId: string, workspaceId: string): KeyDeliverySlot | undefined => {
    const key = keyOf(accountId, workspaceId)
    if (restartBlocked.has(key)) return undefined
    let slot = slots.get(key)
    const signedIn = identity()
    if (slot && slot.generation !== signedIn?.generation) {
      drop(accountId, workspaceId)
      slot = undefined
    }
    if (slot) return slot
    if (!ports.store || signedIn?.userId !== accountId) return undefined
    let persisted: PersistedMemberKeyDelivery[]
    try {
      persisted = ports.store.list(accountId, workspaceId)
    } catch {
      return undefined
    }
    if (persisted.length === 0) return undefined
    slot = slotFor(accountId, workspaceId)
    return slot
  }
  function slotFor(accountId: string, workspaceId: string) {
    const key = keyOf(accountId, workspaceId)
    let slot = slots.get(key)
    const generation = identity()?.generation
    if (slot && slot.generation !== generation) {
      drop(accountId, workspaceId)
      slot = undefined
    }
    if (!slot) {
      slot = {
        requests: new Map(),
        firstPasses: new Map(),
        generation,
        again: false,
        autoRetries: 0
      }
      slots.set(key, slot)
      hydrateSlot(accountId, workspaceId, slot)
    }
    return slot
  }
  /** Drops a slot and its pending due timer: terminal delivery or a changed account. An
   * in-flight round sees `aborted` at its next step; its first-pass waiters end now. */
  function drop(accountId: string, workspaceId: string) {
    const key = keyOf(accountId, workspaceId)
    const slot = slots.get(key)
    if (!slot) return
    slot.aborted = true
    if (slot.timer !== undefined) ports.timers().clear(slot.timer)
    slot.timer = undefined
    slots.delete(key)
    for (const requestId of [...slot.firstPasses.keys()]) settleFirstPass(slot, requestId)
  }
  /** Old delivery work never borrows a later login, even for the same account. */
  function current(accountId: string, slot: { generation: number | undefined }) {
    const signedIn = identity()
    return signedIn?.userId === accountId && signedIn.generation === slot.generation
  }
  /** Drops every slot of a removed or reset workspace (all accounts when `accountId` is
   * absent, every workspace when `workspaceId` is too): nothing reopens it afterwards. */
  function dropWorkspace(workspaceId?: string, accountId?: string) {
    const matches = (key: string) => {
      const [account, workspace] = key.split('\n')
      return (
        (accountId === undefined || account === accountId) &&
        (workspaceId === undefined || workspace === workspaceId)
      )
    }
    for (const key of [...slots.keys()]) {
      if (matches(key)) {
        const [account, workspace] = key.split('\n')
        drop(account!, workspace!)
      }
    }
    for (const key of [...restartBlocked]) {
      if (matches(key)) restartBlocked.delete(key)
    }
    try {
      ports.store?.removeWorkspace(workspaceId, accountId)
    } catch {
      /* Ignore transient store failures on cleanup. */
    }
  }
  /** Schedules the next round at the earliest retryable failure's `retryAt`, or at once for
   * a request admitted after the last pass began. Bounded per slot; the timer re-checks the
   * signed-in account and drops the slot if it changed. A delivery may reopen a workspace
   * no window is reading (main's reader is held only during a round), but never one that
   * was removed or reset: those drop their slot. */
  function schedule(accountId: string, workspaceId: string) {
    const key = keyOf(accountId, workspaceId)
    const slot = slots.get(key)
    if (!slot || slot.active) return
    if (slot.timer !== undefined) ports.timers().clear(slot.timer)
    slot.timer = undefined
    if (slot.autoRetries >= KEY_DELIVERY_AUTO_RETRIES) return
    const due = [...slot.requests.values()]
      .filter(
        (delivery) =>
          delivery.state === 'pending' ||
          (delivery.state === 'failed' && !TERMINAL_KEY_DELIVERY.has(delivery.code ?? ''))
      )
      .map((delivery) => (delivery.state === 'pending' ? 0 : delivery.retryAt))
    if (due.length === 0) return
    const now = nowOrZero()
    slot.timer = ports.timers().set(
      () => {
        if (slots.get(key) !== slot) return
        slot.timer = undefined
        if (!current(accountId, slot)) {
          drop(accountId, workspaceId)
          return
        }
        slot.autoRetries += 1
        void run(accountId, workspaceId)
      },
      Math.max(0, Math.min(...due) - now)
    )
  }
  /** Registers one admitted device and starts its round at once; never awaited. */
  function track(accountId: string, workspaceId: string, requestId: string, device: string) {
    const slot = slotFor(accountId, workspaceId)
    slot.autoRetries = 0
    slot.requests.delete(requestId)
    const entry: MemberKeyDelivery = { state: 'pending', device, attempts: 0, retryAt: 0 }
    slot.requests.set(requestId, entry)
    persist(accountId, workspaceId, requestId, entry)
    if (!slot.firstPasses.has(requestId)) slot.firstPasses.set(requestId, Deferred.makeUnsafe())
    logMemberKeys('key-delivery', requestId, { state: 'pending' })
    while (slot.requests.size > KEY_DELIVERY_RETAINED) {
      const settled = [...slot.requests].find(([, delivery]) => delivery.state === 'delivered')
      const evicted = settled?.[0] ?? slot.requests.keys().next().value!
      const evictedState = slot.requests.get(evicted)?.state
      slot.requests.delete(evicted)
      settleFirstPass(slot, evicted)
      if (evictedState !== 'delivered') {
        try {
          ports.store?.remove(accountId, workspaceId, evicted)
        } catch {
          /* Ignore transient store failures on cleanup. */
        }
      }
    }
    void run(accountId, workspaceId)
    return slot.requests.get(requestId)!.state
  }
  /** Completes when the first pass covering this tracked request ends, however it ends
   * (delivered, retryable failure before any backoff, terminal, dropped slot). Never
   * fails; an unknown request completes at once. Waiting never affects the delivery. */
  function firstPass(
    accountId: string,
    workspaceId: string,
    requestId: string
  ): Effect.Effect<void, never> {
    return Effect.suspend(() => {
      const pass = slots.get(keyOf(accountId, workspaceId))?.firstPasses.get(requestId)
      return pass ? Deferred.await(pass) : Effect.void
    })
  }
  /** Due polls (admission worker, team settings) start a round for due requests. */
  function retryDue(accountId: string, workspaceId: string) {
    const slot = ensureHydrated(accountId, workspaceId)
    if (slot && !current(accountId, slot)) {
      drop(accountId, workspaceId)
      return
    }
    if (!slot || slot.active) return
    const now = ports.now()
    if (
      [...slot.requests.values()].some(
        (delivery) =>
          delivery.state === 'pending' ||
          (delivery.state === 'failed' &&
            delivery.retryAt <= now &&
            !TERMINAL_KEY_DELIVERY.has(delivery.code ?? ''))
      )
    )
      void run(accountId, workspaceId)
  }
  /** Records one pass's outcome on the requests it covered. `true` ends the slot run. */
  function recordPass(
    accountId: string,
    workspaceId: string,
    slot: KeyDeliverySlot,
    covered: readonly MemberKeyDelivery[],
    idOf: ReadonlyMap<MemberKeyDelivery, string>,
    outcome: { ok: true; evidence: Map<string, string> } | { ok: false; cause: unknown }
  ): boolean {
    const owned = () => slots.get(keyOf(accountId, workspaceId)) === slot
    const retry = (delivery: MemberKeyDelivery, code: string) => {
      const requestId = idOf.get(delivery)!
      if (slot.requests.get(requestId) !== delivery) return
      delivery.attempts += 1
      delivery.state = 'failed'
      delivery.code = code
      logMemberKeys('key-delivery', requestId, { state: 'failed', code })
      delivery.retryAt = retryAt(ports.now(), delivery.attempts)
      persist(accountId, workspaceId, requestId, delivery)
    }
    if (!outcome.ok) {
      ports.remember(outcome.cause)
      if (!current(accountId, slot) && owned()) drop(accountId, workspaceId)
      if (slot.aborted) return true
      const code = ports.code(outcome.cause)
      // Terminal: this device can no longer deliver; drop the slot, never retry.
      if (TERMINAL_KEY_DELIVERY.has(code)) {
        for (const delivery of covered) {
          const requestId = idOf.get(delivery)!
          logMemberKeys('key-delivery', requestId, { state: 'ended', code })
          if (PERMANENT_KEY_DELIVERY.has(code)) {
            try {
              ports.store?.remove(accountId, workspaceId, requestId)
            } catch {
              /* Ignore transient store failures on cleanup. */
            }
          }
        }
        if (owned()) {
          if (!PERMANENT_KEY_DELIVERY.has(code)) restartBlocked.add(keyOf(accountId, workspaceId))
          drop(accountId, workspaceId)
        }
        return true
      }
      for (const delivery of covered) retry(delivery, code)
      return true
    }
    if (!current(accountId, slot)) {
      if (owned()) drop(accountId, workspaceId)
      return true
    }
    if (slot.aborted) return true
    // Delivered only on positive per-device evidence; every other outcome retries.
    for (const delivery of covered) {
      const requestId = idOf.get(delivery)!
      if (slot.requests.get(requestId) !== delivery) continue
      const result = outcome.evidence.get(delivery.device) ?? KEY_DELIVERY_NOT_INGESTED
      if (result !== 'delivered') {
        retry(delivery, result)
        continue
      }
      delivery.state = 'delivered'
      delivery.attempts = 0
      persist(accountId, workspaceId, requestId, delivery)
      logMemberKeys('key-delivery', requestId, { state: 'delivered' })
    }
    return !slot.again
  }
  /** A request admitted during a round gets one follow-up pass; later ones wait for a poll.
   * A wake-aborted pre-sleep pass immediately retries inside this same serialized fiber. */
  const passes = (accountId: string, workspaceId: string, slot: KeyDeliverySlot) =>
    Effect.gen(function* () {
      let pass = 0
      while (pass < 2) {
        // Sign-out or an account change ends this account's delivery at once.
        if (!slot.aborted && !current(accountId, slot)) drop(accountId, workspaceId)
        if (slot.aborted) return
        slot.again = false
        const coveredEntries = [...slot.requests].filter(
          ([, delivery]) =>
            delivery.state !== 'delivered' && !TERMINAL_KEY_DELIVERY.has(delivery.code ?? '')
        )
        const covered = coveredEntries.map(([, delivery]) => delivery)
        const idOf = new Map(coveredEntries.map(([requestId, delivery]) => [delivery, requestId]))
        if (covered.length === 0) return
        for (const delivery of covered) {
          delivery.state = 'delivering'
          delete delivery.code
          logMemberKeys('key-delivery', idOf.get(delivery)!, { state: 'delivering' })
        }
        const roundAbort = new AbortController()
        const active = slot.active!
        active.abort = () => roundAbort.abort()
        active.startedAt = nowOrZero()
        const delivered = yield* Effect.result(
          deliver(
            accountId,
            workspaceId,
            new Set(covered.map((delivery) => delivery.device)),
            () => slot.aborted === true || roundAbort.signal.aborted || !current(accountId, slot),
            covered.every((delivery) => delivery.attempts === 0),
            roundAbort.signal
          )
        )
        active.abort = () => {}
        if (active.waking) {
          active.waking = false
          if (slot.aborted) return
          for (const delivery of covered) {
            if (delivery.state !== 'delivering') continue
            delivery.state = 'pending'
            delivery.retryAt = 0
            delete delivery.code
          }
          slot.autoRetries = 0
          pass = 0
          continue
        }
        const done = recordPass(
          accountId,
          workspaceId,
          slot,
          covered,
          idOf,
          delivered._tag === 'Success'
            ? { ok: true, evidence: delivered.success }
            : { ok: false, cause: delivered.failure }
        )
        for (const [requestId] of coveredEntries) settleFirstPass(slot, requestId)
        if (done) return
        pass += 1
      }
    })
  /** After the slot's fiber ends, however it ends. */
  function finish(accountId: string, workspaceId: string, slot: KeyDeliverySlot) {
    const waking = slot.active?.waking === true
    slot.active = undefined
    const owned = slots.get(keyOf(accountId, workspaceId)) === slot
    const persistAllowed = owned && !slot.aborted && current(accountId, slot)
    if (persistAllowed) {
      // An unexpected exception must not leave a request shown as sending forever:
      // anything still delivering becomes retryable on the next due poll.
      const now = nowOrZero()
      for (const [requestId, delivery] of slot.requests) {
        if (delivery.state !== 'delivering') continue
        if (waking) {
          delivery.state = 'pending'
          delivery.retryAt = 0
          delete delivery.code
          slot.autoRetries = 0
          persist(accountId, workspaceId, requestId, delivery)
          continue
        }
        delivery.attempts += 1
        delivery.state = 'failed'
        delivery.code = KEY_DELIVERY_INTERRUPTED
        delivery.retryAt = retryAt(now, delivery.attempts)
        persist(accountId, workspaceId, requestId, delivery)
        try {
          logMemberKeys('key-delivery', requestId, {
            state: 'failed',
            code: KEY_DELIVERY_INTERRUPTED
          })
        } catch {
          /* Diagnostics never block the reset. */
        }
      }
    }
    for (const requestId of [...slot.firstPasses.keys()]) {
      const delivery = slot.requests.get(requestId)
      if (!delivery || delivery.state !== 'pending' || !persistAllowed)
        settleFirstPass(slot, requestId)
    }
    if (persistAllowed) schedule(accountId, workspaceId)
  }
  /** Never rejects: every outcome is recorded on the covered requests. One fiber per slot;
   * a call while it runs asks for the follow-up pass and shares its completion. */
  function run(accountId: string, workspaceId: string): Promise<void> {
    const slot = slotFor(accountId, workspaceId)
    if (slot.active) {
      slot.again = true
      return slot.active.promise
    }
    let settle!: () => void
    const promise = new Promise<void>((resolve) => (settle = resolve))
    slot.active = {
      promise,
      startedAt: nowOrZero(),
      abort: () => {},
      waking: false
    }
    Effect.runFork(
      passes(accountId, workspaceId, slot).pipe(
        Effect.catchCause((cause) => remembering(Cause.squash(cause))),
        Effect.ensuring(
          Effect.sync(() => {
            try {
              finish(accountId, workspaceId, slot)
            } finally {
              settle()
            }
          })
        )
      )
    )
    return promise
  }
  /** Re-evaluates due retries and aborts only pre-sleep in-flight passes on OS wake.
   * Standalone wakes (`sleptAt === undefined`) never abort a healthy in-flight pass. */
  function wake(sleptAt?: number) {
    const now = nowOrZero()
    for (const [key, slot] of [...slots.entries()]) {
      const [accountId, workspaceId] = key.split('\n') as [string, string]
      if (!current(accountId, slot)) {
        drop(accountId, workspaceId)
        continue
      }
      if (slot.active) {
        if (sleptAt === undefined || slot.active.startedAt > sleptAt) continue
        slot.active.waking = true
        slot.active.abort()
        continue
      }
      if (slot.timer !== undefined) {
        ports.timers().clear(slot.timer)
        slot.timer = undefined
      }
      const hasDue = [...slot.requests.values()].some(
        (delivery) =>
          delivery.state === 'pending' ||
          (delivery.state === 'failed' &&
            delivery.retryAt <= now &&
            !TERMINAL_KEY_DELIVERY.has(delivery.code ?? ''))
      )
      if (hasDue) {
        slot.autoRetries = 0
        void run(accountId, workspaceId)
      } else {
        schedule(accountId, workspaceId)
      }
    }
  }
  /** One key round under a main-owned reader, so closing every window cannot stop it.
   * Ingests relay history first, runs the round for devices the local verified ledger
   * targets, then returns per-device evidence: 'delivered' or a retryable code. */
  const deliver = (
    accountId: string,
    workspaceId: string,
    devices: Set<string>,
    aborted: () => boolean = () => false,
    skipIngestIfAdmitted = false,
    abortSignal?: AbortSignal
  ) =>
    Effect.gen(function* () {
      const bindSignal = (signal: AbortSignal) =>
        abortSignal ? AbortSignal.any([signal, abortSignal]) : signal
      const scope = ports.scope(workspaceId)
      const turn = <A extends unknown>(work: (owner: Owner) => Effect.Effect<A, unknown>) =>
        promised(() => scope(work))
      /** Runs an effect a turn returned, outside the account lock. */
      const outside = <A extends unknown>(effect: Effect.Effect<A, unknown>) =>
        promised(() => ports.run(accountId, effect))
      const cloud = yield* promised(() => ports.cloud())
      if (cloud.accountId !== accountId)
        return yield* Effect.fail(new Error('e2ee_account_mismatch'))
      // A removed or reset workspace is never reopened by a round that started earlier;
      // the check runs under the account lock, immediately before the open. The reader
      // is released however the round ends, so a close drain never waits on it.
      const acquireReaderAttempt = (drained: boolean) =>
        turn((owner) =>
          owner.accountId !== accountId
            ? Effect.fail(new Error('e2ee_account_mismatch'))
            : aborted()
              ? Effect.fail(new Error('e2ee_key_delivery_aborted'))
              : Effect.gen(function* () {
                  if (!drained && typeof owner.host.pendingClose === 'function') {
                    const closing = yield* owner.host.pendingClose(workspaceId)
                    if (closing) return { kind: 'closing' as const, closing }
                  }
                  yield* owner.host.open(workspaceId)
                  const readers = owner.readers.get(workspaceId) ?? new Map<number, number>()
                  readers.set(KEY_DELIVERY_READER, (readers.get(KEY_DELIVERY_READER) ?? 0) + 1)
                  owner.readers.set(workspaceId, readers)
                  return { kind: 'opened' as const }
                })
        )
      const acquireReader = Effect.gen(function* () {
        const first = yield* acquireReaderAttempt(false)
        if (first.kind === 'opened') return
        yield* outside(first.closing)
        const second = yield* acquireReaderAttempt(true)
        if (second.kind !== 'opened') return yield* Effect.fail(new Error('e2ee_closed'))
      })
      const releaseReader = turn((owner) =>
        Effect.gen(function* () {
          const readers = owner.readers.get(workspaceId)
          const count = readers?.get(KEY_DELIVERY_READER) ?? 0
          if (count > 1) readers!.set(KEY_DELIVERY_READER, count - 1)
          else readers?.delete(KEY_DELIVERY_READER)
          if (readers?.size === 0) {
            const drain = yield* owner.host.beginCloseWorkspace(workspaceId)
            owner.readers.delete(workspaceId)
            return drain
          }
          return Effect.void
        })
      ).pipe(Effect.flatMap(outside), Effect.catch(remembering))
      const isTarget = (device: string) =>
        device
          ? turn((owner) => owner.host.keyDeliveryTarget(workspaceId, device))
          : Effect.succeed(false)
      const round = Effect.gen(function* () {
        // Right after local admission + refresh, every target device is already in the
        // verified local ledger; skip the redundant history round-trip on the initial pass.
        // Any retry pass re-ingests first in case epoch/membership advanced in the meantime.
        let needsIngest = !skipIngestIfAdmitted
        if (!needsIngest)
          for (const device of devices)
            if (!(yield* isTarget(device))) {
              needsIngest = true
              break
            }
        if (needsIngest) {
          const ingested = yield* Effect.result(
            ingestEffect(accountId, workspaceId, scope, cloud, abortSignal)
          )
          // A lagging relay leaves targets unconfirmed below; only terminal causes stop here.
          if (ingested._tag === 'Failure') {
            if (TERMINAL_KEY_DELIVERY.has(ports.code(ingested.failure)))
              return yield* Effect.fail(ingested.failure)
            ports.remember(ingested.failure)
          }
        }
        const evidence = new Map<string, string>()
        const targets: string[] = []
        for (const device of devices)
          if (yield* isTarget(device)) targets.push(device)
          else evidence.set(device, KEY_DELIVERY_NOT_INGESTED)
        if (targets.length === 0 || aborted()) return evidence
        const credential = yield* turn((owner) => owner.bootstrap.deviceCredential(workspaceId))
        const roundMailboxes = new WeakMap<AbortSignal, ReturnType<Cloud['client']['mailbox']>>()
        const mailbox = (signal: AbortSignal) => {
          let instance = roundMailboxes.get(signal)
          if (!instance) {
            instance = cloud.client.mailbox({ workspaceId, credential }, bindSignal(signal))
            roundMailboxes.set(signal, instance)
          }
          return instance
        }
        // #2459: the control-only approver may not hold the current key yet.
        // Receive on this main-owned reader, without putting it back on the approval wait.
        if (!(yield* turn((owner) => owner.host.status(workspaceId))).hasCurrentKey) {
          if (aborted()) return evidence
          const receive = yield* turn((owner) =>
            Effect.succeed(
              owner.host
                .receiveKeys(workspaceId, mailbox, (signal) =>
                  cloud.client.staging({ workspaceId, credential }, bindSignal(signal))
                )
                .pipe(Effect.mapError((error) => terminalKeyRoundCause(error) ?? error))
            )
          )
          yield* outside(receive)
        }
        if (aborted()) return evidence
        // Distribution: report flush and repair remain owned by full rounds.
        const work = yield* turn((owner) =>
          Effect.succeed(
            owner.host
              .distributeKeys(workspaceId, mailbox, targets)
              .pipe(Effect.mapError((error) => terminalKeyRoundCause(error) ?? error))
          )
        )
        yield* outside(work)
        // A successful round is not evidence: an ineligible sender, a blocked target or a
        // joined round all succeed. Ask the mailbox per device, outside the account lock.
        const checks = yield* Effect.forEach(targets, (device) =>
          turn((owner) =>
            Effect.succeed(owner.host.keyDeliveryEvidence(workspaceId, device, mailbox))
          ).pipe(Effect.map((check) => [device, check] as const))
        )
        const results = yield* Effect.forEach(
          checks,
          ([device, check]) => outside(check).pipe(Effect.map((value) => [device, value] as const)),
          { concurrency: 8 }
        )
        for (const [device, value] of results) evidence.set(device, value)
        return evidence
      })
      return yield* Effect.acquireUseRelease(
        acquireReader,
        () => round,
        () => releaseReader
      )
    })
  /** Main-owned ledger ingest: the renderer reader that ran the approval may be gone. */
  const ingestEffect = (
    accountId: string,
    workspaceId: string,
    scope: KeyDeliveryScope,
    cloud: Cloud,
    signal?: AbortSignal
  ) =>
    Effect.gen(function* () {
      const status = yield* promised(() => scope((owner) => owner.host.status(workspaceId)))
      const after = status.position ?? undefined
      let cursor: string | undefined
      let checkpoint: import('@lody/cloud-api').E2eeLedgerTip | undefined
      for (let index = 0; index < 256; index++) {
        const page = yield* cloud.client.history(
          {
            workspaceId,
            ...(cursor ? { cursor, checkpoint } : after ? { after } : {})
          },
          signal
        )
        checkpoint ??= page.checkpoint
        const ingested = yield* promised(() =>
          scope((owner) => Effect.succeed(owner.host.ingestLedgerRecords(workspaceId, page)))
        )
        yield* promised(() => ports.run(accountId, ingested))
        if (!page.nextCursor) return
        cursor = page.nextCursor
      }
      // Still paging: this ledger is not confirmed current. Not terminal; a later call resumes.
      return yield* Effect.fail(new Error('e2ee_history_not_caught_up'))
    })
  /** Promise boundary for the admission worker's catch-up; rejects with the raw cause. */
  function ingest(accountId: string, workspaceId: string, scope: KeyDeliveryScope, cloud: Cloud) {
    return Effect.runPromise(
      Effect.result(ingestEffect(accountId, workspaceId, scope, cloud))
    ).then((ingested) => {
      if (ingested._tag === 'Failure') throw ingested.failure
    })
  }
  /** Public views of this account's deliveries in one workspace, after a due poll. */
  function list(accountId: string, workspaceId: string) {
    retryDue(accountId, workspaceId)
    const slot = slots.get(keyOf(accountId, workspaceId))
    return [...(slot?.requests ?? [])].map(([requestId, delivery]) =>
      keyDeliveryView(requestId, delivery)
    )
  }
  /** An explicit retry skips the backoff wait, never the terminal access-loss result.
   * `null` when the request is unknown to this account's current login. */
  function retryNow(accountId: string, workspaceId: string, requestId: string) {
    const slot = ensureHydrated(accountId, workspaceId)
    if (slot && !current(accountId, slot)) {
      drop(accountId, workspaceId)
      return null
    }
    const delivery = slot?.requests.get(requestId)
    if (!slot || !delivery) return null
    if (delivery.state === 'failed') {
      delivery.retryAt = 0
      persist(accountId, workspaceId, requestId, delivery)
    }
    slot.autoRetries = 0
    void run(accountId, workspaceId)
    return keyDeliveryView(requestId, delivery)
  }
  /** Synchronization point for the owning tests; production callers never await delivery. */
  function idle(accountId: string, workspaceId: string) {
    return slots.get(keyOf(accountId, workspaceId))?.active?.promise ?? Promise.resolve()
  }
  /** Register an inline attempt before publication, without starting network work.
   * Its completion is fenced to this exact slot and login, including after reset. */
  function prepareInline(
    accountId: string,
    workspaceId: string,
    requestId: string,
    device: string
  ) {
    const slot = slotFor(accountId, workspaceId)
    const delivery: MemberKeyDelivery = { state: 'delivering', device, attempts: 0, retryAt: 0 }
    const active = () =>
      slots.get(keyOf(accountId, workspaceId)) === slot && current(accountId, slot) && !slot.aborted
    slot.requests.set(requestId, delivery)
    persist(accountId, workspaceId, requestId, delivery)
    while (slot.requests.size > KEY_DELIVERY_RETAINED) {
      const removable = [...slot.requests].find(
        ([id, item]) => id !== requestId && item.state === 'delivered'
      )
      const evicted = removable?.[0] ?? slot.requests.keys().next().value!
      slot.requests.delete(evicted)
      settleFirstPass(slot, evicted)
    }
    return {
      active,
      delivered: () => {
        if (!active() || slot.requests.get(requestId) !== delivery) return
        delivery.state = 'delivered'
        persist(accountId, workspaceId, requestId, delivery)
        settleFirstPass(slot, requestId)
      }
    }
  }
  return {
    slots,
    track,
    firstPass,
    retryDue,
    list,
    retryNow,
    dropWorkspace,
    ingest,
    idle,
    wake,
    prepareInline
  }
}
export type DesktopKeyDelivery = ReturnType<typeof makeDesktopKeyDelivery>
