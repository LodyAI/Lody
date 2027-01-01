import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Deferred, Effect, Exit, Fiber, Layer, Result, Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { recoveryHistoryBatcher } from './e2ee-recovery-history.mts'
import { RecoveryVaults } from '@lody/e2ee-core'
import { RecoveryVaultLocalStore, RecoveryVaultStore } from '@lody/e2ee-core/services'
import { decodeRecoveryVaultCiphertext } from '@lody/e2ee-core/host'
import { sqliteRecoveryVaultLocalStore } from '@lody/e2ee-core/adapters/node-sqlite'
import { encodeCbor, parseRecoveryFile, vaultCiphertextDigest } from '@lody/e2ee-core/protocol'
import {
  LODY_CLOUD_RECOVERY_SERVICE_LOCATOR,
  recoveryServiceLocator
} from '@lody/e2ee-client/recovery-locator'
import { makeMacosPasskeyPort } from './e2ee-passkey-macos.mts'
import { makeE2eeCloudClient } from './e2ee-cloud-client.mts'
import {
  abandonAccountVaultReplacement,
  beginAccountVaultReplacement,
  continueAccountVaultReplacement,
  createAccountRecoveryVault,
  createAccountRecoveryVaultWithPasskey,
  createAccountRecoveryVaultWithPassword,
  defaultPasskeyLabel,
  enrollRecoveryPasskey,
  recentAccountSecurityEvents,
  listRecoveryPasskeys,
  removeRecoveryPasskey,
  removeRecoveryPassword,
  passkeyLabel,
  inspectRecoveryFile,
  readRecoveryFile,
  recoveryReplacementPlan,
  recoveryRestoreTarget,
  recoveryVaultEnabled,
  recoveryVaultFailure,
  recoveryVaultLocator,
  replaceAccountRecoveryVault,
  restoreAccountWorkspaces,
  saveAccountRecoveryFile,
  saveRecoveryFile,
  setRecoveryPassword,
  setupWorkspaceRecovery,
  setupWorkspacesRecovery
} from './e2ee-recovery-vault.mts'

const response = (value) => Response.json({ status: 'success', value })
const SITE = recoveryVaultLocator('https://lody.ai/')

// Synthetic Convex service: one account's immutable entries plus index CAS with
// referenced-entry checks, exactly as the declared `e2eeRecoveryVault` contract.
function syntheticService({ missingReadEntries = false } = {}) {
  const entries = new Map(),
    index = new Map(),
    calls = [],
    requests = [],
    failDeletes = { value: 0 },
    replacement = { current: null, replacing: null }
  const key = (vaultId, entryId) => `${vaultId}/${entryId}`
  const fetch = async (_url, init) => {
    const {
      path,
      args: [args]
    } = JSON.parse(init.body)
    calls.push(path)
    requests.push(init.body)
    switch (path) {
      case 'e2eeRecoveryVault:putImmutable': {
        const before = entries.get(key(args.vaultId, args.entry.entryId))
        if (before && JSON.stringify(before) !== JSON.stringify(args.entry))
          throw new Error('immutable')
        entries.set(key(args.vaultId, args.entry.entryId), args.entry)
        return response({ ok: true })
      }
      case 'e2eeRecoveryVault:readEntry':
        return response(entries.get(key(args.vaultId, args.entryId)) ?? null)
      case 'e2eeRecoveryVault:readEntries':
        if (missingReadEntries)
          return Response.json({
            status: 'error',
            errorMessage: "Could not find public function for 'e2eeRecoveryVault:readEntries'"
          })
        if (args.entryIds.length > 8)
          return Response.json({
            status: 'error',
            errorData: { code: 'e2ee_recovery_vault_invalid' }
          })
        return response(args.entryIds.map((id) => entries.get(key(args.vaultId, id)) ?? null))
      case 'e2eeRecoveryVault:readIndex':
        return response(index.get(args.vaultId)?.entry ?? null)
      case 'e2eeRecoveryVault:compareAndSwapIndex': {
        const current = index.get(args.vaultId) ?? null
        const same =
          args.expected === null
            ? current === null
            : current?.revision === args.expected.revision &&
              current?.digest === args.expected.digest
        if (!same || args.referencedEntryIds.some((id) => !entries.has(key(args.vaultId, id))))
          return response({ outcome: 'Conflict' })
        const next = Result.getOrThrow(decodeRecoveryVaultCiphertext(args.next))
        index.set(args.vaultId, {
          referenced: args.referencedEntryIds,
          entry: args.next,
          revision: next.revision,
          digest: vaultCiphertextDigest(next)
        })
        return response({ outcome: 'Committed' })
      }
      case 'accountSecurityEvents:list':
        return response({
          events: [
            { id: 'a', kind: 'vault_replacement_reserved', occurredAt: 1_000 },
            { id: 'b', kind: 'personal_device_recovered', occurredAt: 3_000 },
            { id: 'c', kind: 'some_future_kind', occurredAt: 2_000 }
          ],
          nextCursor: null
        })
      case 'e2eeRecoveryVault:deleteUnreferenced': {
        if (failDeletes.value > 0) {
          failDeletes.value -= 1
          throw new Error('synthetic lost delete')
        }
        const current = index.get(args.vaultId)
        if (
          current?.revision !== args.expectedIndex.revision ||
          current?.digest !== args.expectedIndex.digest ||
          current.referenced.includes(args.entryId)
        )
          throw new Error('referenced')
        entries.delete(key(args.vaultId, args.entryId))
        return response({ ok: true })
      }
      case 'e2eeRecoveryVault:replacementState':
        return response(replacement)
      case 'e2eeRecoveryVault:reserveReplacementVault':
        replacement.replacing = args.vaultId
        return response({ ok: true })
      case 'e2eeRecoveryVault:abandonReplacement':
        replacement.replacing = null
        return response({ ok: true })
      case 'e2eeRecoveryVault:finishReplacement':
        if (!index.get(args.newVaultId)) throw new Error('e2ee_recovery_vault_conflict')
        replacement.current = args.newVaultId
        replacement.replacing = null
        return response({ ok: true })
      case 'e2eeRecoveryVault:hasAccountVault':
        return response({ exists: entries.size > 0 })
      default:
        throw new Error(`unexpected endpoint ${path}`)
    }
  }
  return { entries, index, calls, requests, fetch, replacement, failDeletes }
}

async function withClient(service, work) {
  const scope = await Effect.runPromise(Scope.make())
  try {
    const client = await Effect.runPromise(
      makeE2eeCloudClient({
        platformKind: 'cloud',
        deploymentUrl: 'https://synthetic.convex.cloud',
        convexToken: async () => ({ data: { token: 'synthetic-auth-jwt' } }),
        fetch: service.fetch
      }).pipe(Scope.provide(scope))
    )
    return await work(client.recoveryVault(), client)
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
}

void test('recovery defaults on while off and malformed explicit configuration refuse', () => {
  assert.equal(recoveryVaultEnabled({}), true)
  assert.equal(recoveryVaultEnabled({ LODY_E2EE_RECOVERY_VAULT: 'on' }), true)
  assert.equal(recoveryVaultEnabled({ LODY_E2EE_RECOVERY_VAULT: ' on ' }), true)
  for (const mode of ['off', ' off ', '', ' ', 'maybe', 'ON'])
    assert.equal(recoveryVaultEnabled({ LODY_E2EE_RECOVERY_VAULT: mode }), false)
})

void test('creates an account vault, reopens it from the saved file through the wire, and rejects a foreign file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const filePath = join(dir, 'lody-recovery.lodyrecovery')
    const journalPath = join(dir, 'recovery-vault.sqlite')
    const created = await withClient(service, (store) =>
      Effect.runPromise(
        createAccountRecoveryVault({
          journalPath,
          store,
          exists: Effect.succeed(false),
          locator: SITE,
          persist: (file) =>
            Effect.sync(() => {
              writeFileSync(filePath, file, { mode: 0o600 })
              return new Uint8Array(readFileSync(filePath))
            })
        })
      )
    )
    assert.match(created.vaultId, /^[0-9a-f]{64}$/)
    const file = new Uint8Array(readFileSync(filePath))
    // The service only ever saw opaque ciphertext: the unlock secret is absent.
    const unlock = file.subarray(file.length - 32)
    for (const entry of service.entries.values())
      assert.equal(Buffer.from(entry.ciphertext, 'hex').includes(Buffer.from(unlock)), false)
    assert.equal(readFileSync(journalPath).includes(Buffer.from(unlock)), false)

    const inspected = await withClient(service, (store) =>
      Effect.runPromise(inspectRecoveryFile({ journalPath, store, locator: SITE, file }))
    )
    assert.deepEqual(inspected, { vaultId: created.vaultId, workspaces: 0 })

    // Same structure, different unlock secret: authentication fails, nothing is created.
    const forged = new Uint8Array(file)
    forged[forged.length - 1] ^= 1
    const before = service.calls.filter((path) => path.endsWith('putImmutable')).length
    const failed = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(inspectRecoveryFile({ journalPath, store, locator: SITE, file: forged }))
      )
    )
    assert.equal(Exit.isFailure(failed), true)
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(failed) ? failed.cause.reasons[0]?.error : null).message,
      'e2ee_recovery_authentication'
    )
    assert.equal(service.calls.filter((path) => path.endsWith('putImmutable')).length, before)

    const oversized = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(
          inspectRecoveryFile({ journalPath, store, locator: SITE, file: new Uint8Array(4097) })
        )
      )
    )
    assert.equal(Exit.isFailure(oversized), true)

    const bundleJson = new TextEncoder().encode(
      JSON.stringify({ v: 2, kind: 'lody-e2ee-recovery-bundle' })
    )
    const wrongFormat = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(inspectRecoveryFile({ journalPath, store, locator: SITE, file: bundleJson }))
      )
    )
    assert.equal(Exit.isFailure(wrongFormat), true)
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(wrongFormat) ? wrongFormat.cause.reasons[0]?.error : null)
        .message,
      'e2ee_recovery_mobile-bundle'
    )

    const oversizedBundleJson = new TextEncoder().encode(
      JSON.stringify({ cipher: 'a'.repeat(5200), v: 2, kind: 'lody-e2ee-recovery-bundle' })
    )
    const oversizedMobile = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(
          inspectRecoveryFile({ journalPath, store, locator: SITE, file: oversizedBundleJson })
        )
      )
    )
    assert.equal(Exit.isFailure(oversizedMobile), true)
    assert.equal(
      recoveryVaultFailure(
        Exit.isFailure(oversizedMobile) ? oversizedMobile.cause.reasons[0]?.error : null
      ).message,
      'e2ee_recovery_mobile-bundle'
    )

    const mobileBundlePath = join(dir, 'mobile-bundle.json')
    writeFileSync(mobileBundlePath, oversizedBundleJson)
    await assert.rejects(() => readRecoveryFile(mobileBundlePath), {
      message: 'e2ee_recovery_mobile-bundle'
    })

    const nestedKindJson = new TextEncoder().encode(
      JSON.stringify({
        payload: { kind: 'lody-e2ee-recovery-bundle' },
        pad: 'b'.repeat(5200)
      })
    )
    const nestedKindInspect = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(
          inspectRecoveryFile({ journalPath, store, locator: SITE, file: nestedKindJson })
        )
      )
    )
    assert.equal(Exit.isFailure(nestedKindInspect), true)
    assert.equal(
      recoveryVaultFailure(
        Exit.isFailure(nestedKindInspect) ? nestedKindInspect.cause.reasons[0]?.error : null
      ).message,
      'e2ee_recovery_invalid-input'
    )

    const nestedKindPath = join(dir, 'nested-kind.json')
    writeFileSync(nestedKindPath, nestedKindJson)
    await assert.rejects(() => readRecoveryFile(nestedKindPath), {
      message: 'e2ee_recovery_invalid-input'
    })

    const unrelatedJson = new TextEncoder().encode(JSON.stringify({ hello: 'world' }))
    const unrelatedFormat = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(inspectRecoveryFile({ journalPath, store, locator: SITE, file: unrelatedJson }))
      )
    )
    assert.equal(Exit.isFailure(unrelatedFormat), true)
    assert.equal(
      recoveryVaultFailure(
        Exit.isFailure(unrelatedFormat) ? unrelatedFormat.cause.reasons[0]?.error : null
      ).message,
      'e2ee_recovery_invalid-input'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a save whose read-back differs fails before the vault is reported created', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const exit = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(
          createAccountRecoveryVault({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            exists: Effect.succeed(false),
            locator: SITE,
            persist: (file) => Effect.sync(() => file.subarray(0, file.length - 1))
          })
        )
      )
    )
    assert.equal(Exit.isFailure(exit), true)
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(exit) ? exit.cause.reasons[0]?.error : null).message,
      'e2ee_recovery_storage'
    )
    assert.equal(service.entries.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('an account with a vault creates nothing and writes no file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    service.entries.set('existing/entry', {})
    let saved = 0
    const failed = await withClient(service, (store, client) =>
      Effect.runPromise(
        Effect.exit(
          createAccountRecoveryVault({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            exists: client.hasRecoveryVault(),
            locator: SITE,
            persist: (file) =>
              Effect.sync(() => {
                saved += 1
                return new Uint8Array(file)
              })
          })
        )
      )
    )
    assert.equal(Exit.isFailure(failed), true)
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(failed) ? failed.cause.reasons[0]?.error : null).message,
      'e2ee_recovery_exists'
    )
    assert.equal(saved, 0)
    assert.equal(service.entries.size, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a failed save uploads nothing, so the account can still create a vault', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const failed = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(
          createAccountRecoveryVault({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            exists: Effect.succeed(false),
            locator: SITE,
            persist: () => Effect.fail(new Error('synthetic disk full'))
          })
        )
      )
    )
    assert.equal(Exit.isFailure(failed), true)
    assert.equal(service.entries.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('saving over a readable file never exposes the new material at the old mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const path = join(dir, 'lody-recovery.lodyrecovery')
    writeFileSync(path, 'previous backup')
    chmodSync(path, 0o644)
    const secret = Buffer.from('new recovery material')
    let checked = false
    await saveRecoveryFile(path, secret, {
      write: async (handle, bytes) => {
        await handle.writeFile(bytes)
        // Fully written but not yet in place: the target is untouched, the copy private.
        assert.equal(readFileSync(path, 'utf8'), 'previous backup')
        const [temporary] = readdirSync(dir).filter((name) => name !== 'lody-recovery.lodyrecovery')
        assert.equal(statSync(join(dir, temporary)).mode & 0o777, 0o600)
        checked = true
      }
    })
    assert.equal(checked, true)
    assert.deepEqual(readFileSync(path), secret)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['lody-recovery.lodyrecovery'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a failed save keeps the existing file byte for byte and leaves no temporary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const path = join(dir, 'lody-recovery.lodyrecovery')
    writeFileSync(path, 'previous backup')
    await assert.rejects(
      saveRecoveryFile(path, Buffer.from('new recovery material'), {
        write: async (handle, bytes) => {
          await handle.write(bytes, 0, 4)
          throw new Error('synthetic disk failure')
        }
      }),
      /synthetic disk failure/
    )
    assert.equal(readFileSync(path, 'utf8'), 'previous backup')
    assert.deepEqual(readdirSync(dir), ['lody-recovery.lodyrecovery'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a first save creates a private file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const path = join(dir, 'lody-recovery.lodyrecovery')
    await saveRecoveryFile(path, Buffer.from('new recovery material'))
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dir), ['lody-recovery.lodyrecovery'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const memorySave = (bytes) => Effect.sync(() => new Uint8Array(bytes))

void test('a replacement reserves the new vault after its file is saved and before any upload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    service.replacement.current = 'a'.repeat(64)
    let saved
    const begun = await withClient(service, (store, client) =>
      Effect.runPromise(
        beginAccountVaultReplacement({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          replacement: client.recoveryVaultReplacement(),
          locator: SITE,
          persist: (file) => {
            saved = new Uint8Array(file)
            return memorySave(file)
          }
        })
      )
    )
    assert.equal(service.replacement.replacing, begun.vaultId)
    assert.equal(service.replacement.current, 'a'.repeat(64))
    assert.ok(saved?.length)
    const reserved = service.calls.indexOf('e2eeRecoveryVault:reserveReplacementVault')
    assert.ok(reserved >= 0)
    assert.ok(reserved < service.calls.indexOf('e2eeRecoveryVault:putImmutable'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const [name, state, code] of [
  ['with no vault to replace', { current: null, replacing: null }, 'e2ee_recovery_missing'],
  [
    'while another replacement runs',
    { current: 'a'.repeat(64), replacing: 'b'.repeat(64) },
    'e2ee_recovery_replacing'
  ]
])
  void test(`a replacement ${name} writes nothing`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
    try {
      const service = syntheticService()
      Object.assign(service.replacement, state)
      let saved = 0
      const failed = await withClient(service, (store, client) =>
        Effect.runPromise(
          Effect.exit(
            beginAccountVaultReplacement({
              journalPath: join(dir, 'recovery-vault.sqlite'),
              store,
              replacement: client.recoveryVaultReplacement(),
              locator: SITE,
              persist: (file) => {
                saved += 1
                return memorySave(file)
              }
            })
          )
        )
      )
      assert.equal(
        recoveryVaultFailure(Exit.isFailure(failed) ? failed.cause.reasons[0]?.error : null)
          .message,
        code
      )
      assert.equal(saved, 0)
      assert.equal(service.entries.size, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

void test('a failed save during replacement reserves nothing and keeps the old vault', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    service.replacement.current = 'a'.repeat(64)
    await withClient(service, (store, client) =>
      Effect.runPromise(
        Effect.exit(
          beginAccountVaultReplacement({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            replacement: client.recoveryVaultReplacement(),
            locator: SITE,
            persist: () => Effect.fail(new Error('synthetic disk full'))
          })
        )
      )
    )
    assert.equal(service.replacement.replacing, null)
    assert.equal(service.entries.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const fakeTarget = (log, outcome = 'Committed') => ({
  id: 'workspace',
  name: 'Workspace',
  append: () => Effect.succeed({ status: 'committed' }),
  refresh: () => Effect.void,
  mailbox: () => ({ fetch: () => Effect.succeed({ items: [] }) }),
  deliver: () => Effect.void,
  owner: () =>
    Effect.succeed({
      setup: () =>
        Effect.sync(() => {
          log.push('setup')
          return { outcome: 'Committed', status: { recoverable: true } }
        }),
      revokeOtherRecoveryDevices: (request) =>
        Effect.sync(() => {
          log.push(request?.compromised ? 'revoke-first' : 'revoke')
          return { outcome }
        })
    }),
  abandonOwner: () =>
    Effect.succeed({
      revokeOwnRecoveryDevice: () =>
        Effect.sync(() => {
          log.push('revoke-own')
          return { outcome }
        })
    })
})

const begunReplacement = async (dir, service) => {
  service.replacement.current = 'a'.repeat(64)
  let file
  const begun = await withClient(service, (store, client) =>
    Effect.runPromise(
      beginAccountVaultReplacement({
        journalPath: join(dir, 'recovery-vault.sqlite'),
        store,
        replacement: client.recoveryVaultReplacement(),
        locator: SITE,
        persist: (bytes) => {
          file = new Uint8Array(bytes)
          return memorySave(bytes)
        }
      })
    )
  )
  return { file, vaultId: begun.vaultId }
}

void test('continuing proves every workspace, revokes, then makes the new vault current', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file, vaultId } = await begunReplacement(dir, service)
    const log = []
    const result = await withClient(service, (store, client) =>
      Effect.runPromise(
        continueAccountVaultReplacement({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          unlock: { method: 'file', file },
          locator: SITE,
          compromised: false,
          replacement: client.recoveryVaultReplacement(),
          workspaces: [fakeTarget(log)]
        })
      )
    )
    assert.deepEqual(result, { outcome: 'Committed', proven: ['workspace'] })
    assert.deepEqual(log, ['setup', 'revoke'])
    assert.deepEqual(service.replacement, { current: vaultId, replacing: null })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a suspected leak revokes before setup and still retires last', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file } = await begunReplacement(dir, service)
    const log = []
    await withClient(service, (store, client) =>
      Effect.runPromise(
        continueAccountVaultReplacement({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          unlock: { method: 'file', file },
          locator: SITE,
          compromised: true,
          replacement: client.recoveryVaultReplacement(),
          workspaces: [fakeTarget(log)]
        })
      )
    )
    assert.deepEqual(log, ['revoke-first', 'setup', 'revoke'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a pending revocation keeps the old vault current', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file, vaultId } = await begunReplacement(dir, service)
    const result = await withClient(service, (store, client) =>
      Effect.runPromise(
        continueAccountVaultReplacement({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          unlock: { method: 'file', file },
          locator: SITE,
          compromised: false,
          replacement: client.recoveryVaultReplacement(),
          workspaces: [fakeTarget([], 'Pending')]
        })
      )
    )
    assert.equal(result.outcome, 'Pending')
    assert.deepEqual(service.replacement, { current: 'a'.repeat(64), replacing: vaultId })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a file for another vault cannot continue the replacement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file } = await begunReplacement(dir, service)
    service.replacement.replacing = 'c'.repeat(64)
    const log = []
    const failed = await withClient(service, (store, client) =>
      Effect.runPromise(
        Effect.exit(
          continueAccountVaultReplacement({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            unlock: { method: 'file', file },
            locator: SITE,
            compromised: false,
            replacement: client.recoveryVaultReplacement(),
            workspaces: [fakeTarget(log)]
          })
        )
      )
    )
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(failed) ? failed.cause.reasons[0]?.error : null).message,
      'e2ee_recovery_authentication'
    )
    assert.deepEqual(log, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('abandoning needs no file, revokes the new R and keeps the current vault', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    await begunReplacement(dir, service)
    const log = []
    const abandon = () =>
      withClient(service, (store, client) =>
        Effect.runPromise(
          abandonAccountVaultReplacement({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            replacement: client.recoveryVaultReplacement(),
            workspaces: [fakeTarget(log)]
          })
        )
      )
    assert.deepEqual(await abandon(), { outcome: 'Committed' })
    assert.deepEqual(log, ['revoke-own'])
    assert.deepEqual(service.replacement, { current: 'a'.repeat(64), replacing: null })
    assert.deepEqual(await abandon(), { outcome: 'None' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('the plan names workspaces this device cannot act on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  const plan = await Effect.runPromise(
    recoveryReplacementPlan({
      journalPath: join(dir, 'recovery-vault.sqlite'),
      store: {},
      replacement: {
        state: () => Effect.succeed({ current: 'a'.repeat(64), replacing: null })
      },
      accountWorkspaces: Effect.succeed([
        { id: 'here', name: 'Here' },
        { id: 'elsewhere', name: 'Elsewhere' }
      ]),
      hasIdentity: (id) => Effect.succeed(id === 'here')
    })
  )
  assert.deepEqual(plan, {
    hasVault: true,
    replaceable: true,
    replacing: false,
    covered: [{ id: 'here', name: 'Here', status: { kind: 'notSet' } }],
    uncovered: [{ id: 'elsewhere', name: 'Elsewhere', status: { kind: 'notSet' } }]
  })
  rmSync(dir, { recursive: true, force: true })
})

void test('the plan waits for two service round trips, also while a replacement is unfinished', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  const roundTrip = (value) => Effect.as(Effect.sleep('100 millis'), value)
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const plan = yield* Effect.forkChild(
          recoveryReplacementPlan({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store: {
              readEntry: () => roundTrip(null),
              readEntries: (_vaultId, ids) => roundTrip(ids.map(() => null)),
              readIndex: () => roundTrip(null)
            },
            replacement: {
              state: () => roundTrip({ current: 'a'.repeat(64), replacing: 'b'.repeat(64) })
            },
            accountWorkspaces: roundTrip([{ id: 'here', name: 'Here' }]),
            hasIdentity: () => Effect.succeed(true)
          })
        )
        yield* TestClock.adjust('200 millis')
        const settled = plan.pollUnsafe()
        yield* Fiber.interrupt(plan)
        assert.ok(settled && Exit.isSuccess(settled))
        assert.deepEqual(settled.value.covered, [
          { id: 'here', name: 'Here', status: { kind: 'notSet' } }
        ])
        assert.equal(settled.value.replacing, true)
      }).pipe(Effect.provide(TestClock.layer()))
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a damaged journal row shows that workspace as unknown and keeps the plan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const journalPath = join(dir, 'recovery-vault.sqlite')
    const vaultId = 'a'.repeat(64)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const local = yield* sqliteRecoveryVaultLocalStore({
            path: journalPath,
            mode: 'create-or-open'
          })
          yield* local.compareAndSwap(
            `vault-v1/${vaultId}/workspace/g1/m1`,
            null,
            Uint8Array.of(0xff, 0x00, 0x13)
          )
        })
      )
    )
    const plan = await Effect.runPromise(
      recoveryReplacementPlan({
        journalPath,
        store: {},
        replacement: { state: () => Effect.succeed({ current: vaultId, replacing: null }) },
        accountWorkspaces: Effect.succeed([{ id: 'here', name: 'Here', genesisHash: 'g1' }]),
        hasIdentity: () => Effect.succeed(true)
      })
    )
    assert.deepEqual(plan.covered, [{ id: 'here', name: 'Here', status: { kind: 'unknown' } }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A journal row in core's canonical DAG-CBOR: small ints, text, null, booleans and maps. */
const journalRow = (value) => {
  const head = (major, length) =>
    length < 24 ? [(major << 5) | length] : [(major << 5) | 24, length]
  const item = (entry) => {
    if (entry === null) return [0xf6]
    if (typeof entry === 'boolean') return [entry ? 0xf5 : 0xf4]
    if (typeof entry === 'number') return head(0, entry)
    if (typeof entry === 'string') {
      const bytes = [...new TextEncoder().encode(entry)]
      return [...head(3, bytes.length), ...bytes]
    }
    const keys = Object.keys(entry).sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
    return [...head(5, keys.length), ...keys.flatMap((key) => [...item(key), ...item(entry[key])])]
  }
  return Uint8Array.from(item(value))
}

void test('a backup counts only while its recovery device is active in the verified ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const journalPath = join(dir, 'recovery-vault.sqlite')
    const vaultId = 'a'.repeat(64)
    const recoveryDevice = 'r'.repeat(64)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const local = yield* sqliteRecoveryVaultLocalStore({
            path: journalPath,
            mode: 'create-or-open'
          })
          yield* local.compareAndSwap(
            `vault-v1/${vaultId}/workspace/g1/m1`,
            null,
            journalRow({
              entryId: 'e'.repeat(64),
              reference: null,
              recoveryDevice,
              record: null,
              stage: 'recoverable',
              lastTest: 1,
              testedEpoch: 2,
              envelopeEpoch: 2,
              skipped: false
            })
          )
        })
      )
    )
    const status = async (ledgerDevices) =>
      (
        await Effect.runPromise(
          recoveryReplacementPlan({
            journalPath,
            store: {},
            replacement: { state: () => Effect.succeed({ current: vaultId, replacing: null }) },
            accountWorkspaces: Effect.succeed([{ id: 'here', name: 'Here', genesisHash: 'g1' }]),
            hasIdentity: () => Effect.succeed(true),
            ledgerDevices: () => ledgerDevices
          })
        )
      ).covered[0].status
    assert.deepEqual(await status(Effect.succeed([{ key: recoveryDevice, kind: 'recovery' }])), {
      kind: 'verified',
      update: 2
    })
    // Revoked by another device, for example a replacement for a suspected leak that stopped.
    assert.deepEqual(await status(Effect.succeed([{ key: 'p'.repeat(64), kind: 'personal' }])), {
      kind: 'revoked'
    })
    assert.deepEqual(await status(Effect.fail(new Error('synthetic locked store'))), {
      kind: 'unknown'
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a workspace whose identity cannot be read does not hide the others from the plan', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const plan = await Effect.runPromise(
      recoveryReplacementPlan({
        journalPath: join(dir, 'recovery-vault.sqlite'),
        store: {},
        replacement: {
          state: () => Effect.succeed({ current: 'a'.repeat(64), replacing: null })
        },
        accountWorkspaces: Effect.succeed([
          { id: 'here', name: 'Here' },
          { id: 'fenced', name: 'Fenced' }
        ]),
        // A removed workspace whose erase is still pending refuses to open its identity.
        hasIdentity: (id) =>
          id === 'fenced' ? Effect.fail(new Error('e2ee_member_removed')) : Effect.succeed(true)
      })
    )
    assert.deepEqual(plan.covered, [{ id: 'here', name: 'Here', status: { kind: 'notSet' } }])
    assert.deepEqual(plan.uncovered, [
      { id: 'fenced', name: 'Fenced', status: { kind: 'unknown' } }
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('setting up one workspace needs the current vault and reports a slow delivery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file, vaultId } = await begunReplacement(dir, service)
    const run = () =>
      withClient(service, (store, client) =>
        Effect.runPromise(
          Effect.exit(
            setupWorkspaceRecovery({
              journalPath: join(dir, 'recovery-vault.sqlite'),
              store,
              unlock: { file, locator: SITE },
              replacement: client.recoveryVaultReplacement(),
              target: {
                ...fakeTarget([]),
                owner: () =>
                  Effect.succeed({
                    setup: () =>
                      Effect.succeed({ outcome: 'Pending', status: { recoverable: false } })
                  })
              }
            })
          )
        )
      )
    const refused = await run()
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(refused) ? refused.cause.reasons[0]?.error : null)
        .message,
      'e2ee_recovery_authentication'
    )
    service.replacement.current = vaultId
    const pending = await run()
    assert.deepEqual(Exit.isSuccess(pending) ? pending.value : null, {
      outcome: 'Pending',
      recoverable: false
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a restore sends the device credential only with the admission and names the R as endorser', async () => {
  const appended = []
  const adopted = []
  const target = recoveryRestoreTarget({
    id: 'workspace',
    name: 'Workspace',
    genesisHash: 'a'.repeat(64),
    append: (request) =>
      Effect.sync(() => {
        appended.push(request)
        return { status: 'committed' }
      }),
    hasIdentity: () => false,
    history: () =>
      Effect.succeed({ startIndex: 0, recordsHex: [], nextCursor: null, checkpoint: null }),
    mailbox: () => ({ fetch: () => Effect.succeed({ items: [] }) }),
    stagedGroup: () => Effect.succeed(null),
    identity: (pin) =>
      Effect.succeed({
        device: {
          enc: 'encryption',
          pin,
          publicKey: { toBytes: () => new Uint8Array(32).fill(6) }
        },
        credentialHash: 'c'.repeat(64)
      }),
    adopt: (join) =>
      Effect.sync(() => {
        adopted.push(join)
      })
  })
  const anchor = {
    genesis: { toBytes: () => new Uint8Array(32) },
    membershipId: { toBytes: () => new Uint8Array(16).fill(1) },
    recovery: { toBytes: () => new Uint8Array(32).fill(2) },
    genesisRecord: new Uint8Array([3])
  }
  const ports = await Effect.runPromise(Effect.scoped(target.connect(anchor)))
  assert.equal(ports.personal.encryptionPublicKey, 'encryption')
  const checkpoint = Result.getOrThrow(encodeCbor([[13], new Uint8Array(64).fill(4)]))
  const credential = new Uint8Array(32).fill(5)
  const result = await Effect.runPromise(
    ports.submitOriginalAsRecovery(checkpoint, undefined, credential, null)
  )
  assert.equal(result.outcome, 'Committed')
  assert.equal('credentialHash' in appended[0], false)
  assert.equal('evidenceHex' in appended[0], false)
  assert.equal(appended[0].signerCredential, '05'.repeat(32))
  assert.deepEqual(credential, new Uint8Array(32))
  const admission = Result.getOrThrow(encodeCbor([[4], new Uint8Array(64).fill(7)]))
  await Effect.runPromise(
    ports.submitOriginalAsRecovery(
      admission,
      undefined,
      new Uint8Array(32).fill(5),
      new Uint8Array([8])
    )
  )
  assert.equal(appended[1].credentialHash, 'c'.repeat(64))
  assert.equal(appended[1].evidenceHex, '08')
  await Effect.runPromise(ports.adopt([]))
  assert.equal(adopted[0].endorser, '02'.repeat(32))
  assert.match(adopted[0].pairingSessionId, /^[0-9a-f]{32}$/)
  const retry = await Effect.runPromise(Effect.scoped(target.connect(anchor)))
  await Effect.runPromise(retry.adopt([]))
  assert.equal(adopted[1].pairingSessionId, adopted[0].pairingSessionId)
})

void test('a setup and a restore whose record was never sent finish after another record took its position', async () => {
  const { envelopeFixture } = await import('../../../../../packages/e2ee-core/test/keys/fixture.ts')
  const P = await import('@lody/e2ee-core/protocol')
  const { makeWorkspaceRecovery, memoryRecoveryEpochKeys } = await import('@lody/e2ee-core')
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  const hex = (bytes) => Buffer.from(bytes).toString('hex')
  try {
    const service = syntheticService()
    const { file, vaultId } = await createdVault(dir, service)
    service.replacement.current = vaultId
    const f = envelopeFixture()
    const genesisHash = hex(f.context.genesis.toBytes())
    const membershipId = Result.getOrThrow(P.Bytes.membershipId(new Uint8Array(16).fill(10)))
    const records = f.records()
    const view = () =>
      Result.getOrThrow(
        P.verifyLedger({
          anchor: f.context.genesis,
          records,
          checkpoint: { head: P.hashRecordBytes(records.at(-1)), length: records.length }
        })
      )
    const takePosition = async () => {
      const proposal = Result.getOrThrow(
        P.prepareLedgerCommand(view(), f.owner.deviceId, {
          _tag: 'DeclareCapabilities',
          capabilities: [1, 2]
        })
      )
      records.push(await Effect.runPromise(P.signLedgerRecord(proposal, f.owner.ledgerSigner)))
    }
    let dropAppend = false
    const fetch = async (url, init) => {
      const {
        path,
        args: [args]
      } = JSON.parse(init.body)
      if (path !== 'e2eeWorkspaces:appendRecord') return service.fetch(url, init)
      if (dropAppend) {
        dropAppend = false
        throw new Error('synthetic append never sent')
      }
      const record = new Uint8Array(Buffer.from(args.recordHex, 'hex'))
      const { body } = Result.getOrThrow(P.decodeRecord(record))
      // As the service does: a record that does not extend the tail is refused by code.
      if (!body.previousHash.equals(view().head))
        return Response.json({
          status: 'error',
          errorMessage: 'refused',
          errorData: { code: 'e2ee_unauthorized_transition' }
        })
      records.push(record)
      return response({ status: 'committed', recordHash: args.requestId })
    }
    const envelope = (recipient, epoch) =>
      Effect.map(
        P.prepareEpochEnvelope({
          context: {
            genesis: f.context.genesis,
            epoch: Result.getOrThrow(P.Bytes.epochNumber(epoch)),
            sender: f.owner.deviceId,
            recipient
          },
          key: f.secret,
          signer: f.owner.ledgerSigner,
          ledger: () => Effect.sync(view)
        }),
        (frame) => ({ sender: f.owner.deviceId, frame })
      )
    const recoveryDevice = () =>
      [...view().inspectState().devices.values()].find((device) => device.kind === 'recovery')
    const unlock = { file, locator: SITE }
    const journalPath = join(dir, 'recovery-vault.sqlite')
    const setup = () =>
      withClient({ fetch }, (store, client) =>
        Effect.runPromise(
          setupWorkspacesRecovery({
            journalPath,
            store,
            unlock,
            replacement: client.recoveryVaultReplacement(),
            targets: [
              {
                ...fakeTarget([]),
                append: (request) => client.appendRecord(request),
                owner: (ports) =>
                  Effect.gen(function* () {
                    const installed = memoryRecoveryEpochKeys()
                    yield* installed.saveAndReload(0, f.secret)
                    return yield* makeWorkspaceRecovery({
                      ...ports,
                      genesis: f.context.genesis,
                      membershipId,
                      personalSigner: f.owner.ledgerSigner,
                      ledger: () => Effect.sync(view),
                      installed,
                      trust: {
                        source: 'synthetic',
                        genesisRecord: f.genesisRecord,
                        head: genesisHash,
                        length: 1
                      },
                      fetchCurrentEnvelope: envelope
                    })
                  })
              }
            ]
          })
        )
      )
    dropAppend = true
    assert.deepEqual(await setup(), [
      { workspaceId: 'workspace', outcome: 'Failed', recoverable: false }
    ])
    assert.equal(dropAppend, false)
    await takePosition()
    assert.deepEqual(await setup(), [
      { workspaceId: 'workspace', outcome: 'Committed', recoverable: true }
    ])

    const restoring = f.ed(42)
    const device = { ...restoring, enc: restoring.encryptionPublicKey }
    let adopted = 0
    const restore = () =>
      withClient({ fetch }, (store, client) =>
        Effect.runPromise(
          restoreAccountWorkspaces({
            journalPath,
            store,
            unlock,
            workspaces: [
              recoveryRestoreTarget({
                id: 'workspace',
                name: 'Workspace',
                genesisHash,
                append: (request) => client.appendRecord(request),
                hasIdentity: () => false,
                history: (next) =>
                  Effect.sync(() => {
                    const startIndex = Number(next?.cursor ?? next?.fromIndex ?? 0)
                    return {
                      workspaceId: 'workspace',
                      genesisHash,
                      startIndex,
                      recordsHex: records.slice(startIndex).map(hex),
                      nextCursor: null,
                      checkpoint: { headHash: hex(view().head.toBytes()), length: records.length },
                      position: `p1:workspace:${records.length}:tail:0`
                    }
                  }),
                mailbox: () => ({
                  fetch: (epoch) =>
                    Effect.map(envelope(recoveryDevice().deviceId, epoch), (row) => ({
                      items: [{ sender: hex(row.sender.toBytes()), frame: row.frame }]
                    }))
                }),
                stagedGroup: () => Effect.succeed(null),
                identity: () => Effect.succeed({ device, credentialHash: 'c'.repeat(64) }),
                adopt: () =>
                  Effect.sync(() => {
                    adopted += 1
                  })
              })
            ]
          })
        )
      )
    dropAppend = true
    assert.deepEqual(await restore(), [
      { workspaceId: 'workspace', name: 'Workspace', outcome: 'Failed' }
    ])
    assert.equal(dropAppend, false)
    await takePosition()
    assert.deepEqual(await restore(), [
      { workspaceId: 'workspace', name: 'Workspace', outcome: 'Committed' }
    ])
    assert.equal(adopted, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a file covering nothing here restores nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file } = await begunReplacement(dir, service)
    const results = await withClient(service, (store) =>
      Effect.runPromise(
        restoreAccountWorkspaces({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          unlock: { file, locator: SITE },
          workspaces: []
        })
      )
    )
    assert.deepEqual(results, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const syntheticAuthenticator = (options = {}) => {
  const credentials = new Map()
  return {
    available: async () => true,
    register: async (request) => {
      const credentialId = `${options.prefix ?? 'credential'}${credentials.size}A`
      credentials.set(credentialId, new Uint8Array(request.userHandle))
      return { credentialId, prfEnabled: options.prf ?? true }
    },
    authenticate: async (request) => {
      const [credentialId, userHandle] = [...credentials].find(
        ([id]) => request.allowCredentialIds.length === 0 || request.allowCredentialIds.includes(id)
      )
      return {
        credentialId,
        userHandle,
        userVerified: true,
        prfFirst: new Uint8Array(32).fill(44)
      }
    }
  }
}

const createdVault = async (dir, service) => {
  let file
  const created = await withClient(service, (store) =>
    Effect.runPromise(
      createAccountRecoveryVault({
        journalPath: join(dir, 'recovery-vault.sqlite'),
        store,
        exists: Effect.succeed(false),
        locator: SITE,
        persist: (bytes) => {
          file = new Uint8Array(bytes)
          return memorySave(bytes)
        }
      })
    )
  )
  return { file, vaultId: created.vaultId }
}

void test('a passkey enrolled with the file then sets up a workspace without it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file, vaultId } = await createdVault(dir, service)
    service.replacement.current = vaultId
    const port = syntheticAuthenticator()
    const enrolled = await withClient(service, (store) =>
      Effect.runPromise(
        enrollRecoveryPasskey({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          file,
          locator: SITE,
          port,
          label: 'iCloud Keychain'
        })
      )
    )
    assert.deepEqual(enrolled, { passkeys: 1, labels: ['iCloud Keychain'] })
    const log = []
    const result = await withClient(service, (store, client) =>
      Effect.runPromise(
        setupWorkspaceRecovery({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          unlock: { passkey: port, locator: SITE },
          replacement: client.recoveryVaultReplacement(),
          target: fakeTarget(log)
        })
      )
    )
    assert.deepEqual(result, { outcome: 'Committed', recoverable: true })
    assert.deepEqual(log, ['setup'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('several workspaces set up after one passkey prompt, and one failure leaves the rest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file, vaultId } = await createdVault(dir, service)
    service.replacement.current = vaultId
    const port = syntheticAuthenticator()
    await withClient(service, (store) =>
      Effect.runPromise(
        enrollRecoveryPasskey({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          file,
          locator: SITE,
          port,
          label: 'iCloud Keychain'
        })
      )
    )
    let prompts = 0
    const counted = {
      ...port,
      authenticate: async (request) => {
        prompts += 1
        return port.authenticate(request)
      }
    }
    const log = []
    const broken = {
      ...fakeTarget(log),
      id: 'broken',
      owner: () => Effect.fail({ code: 'missing' })
    }
    const results = await withClient(service, (store, client) =>
      Effect.runPromise(
        setupWorkspacesRecovery({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          unlock: { passkey: counted, locator: SITE },
          replacement: client.recoveryVaultReplacement(),
          targets: [{ ...fakeTarget(log), id: 'first' }, broken, { ...fakeTarget(log), id: 'last' }]
        })
      )
    )
    assert.equal(prompts, 1)
    assert.deepEqual(results, [
      { workspaceId: 'first', outcome: 'Committed', recoverable: true },
      { workspaceId: 'broken', outcome: 'Failed', recoverable: false },
      { workspaceId: 'last', outcome: 'Committed', recoverable: true }
    ])
    assert.deepEqual(log, ['setup', 'setup'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test(
  'a held backup does not block another workspace and duplicate targets stay serial',
  { timeout: 15000 },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
    try {
      const service = syntheticService()
      const { file, vaultId } = await createdVault(dir, service)
      service.replacement.current = vaultId
      await withClient(service, (store, client) =>
        Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const entered = yield* Deferred.make()
              const release = yield* Deferred.make()
              let held = 0
              let maxHeld = 0
              const first = {
                ...fakeTarget([]),
                id: 'first',
                owner: () =>
                  Effect.gen(function* () {
                    held++
                    maxHeld = Math.max(maxHeld, held)
                    yield* Deferred.succeed(entered, undefined)
                    yield* Deferred.await(release)
                    held--
                    return {
                      setup: () =>
                        Effect.succeed({ outcome: 'Committed', status: { recoverable: true } })
                    }
                  })
              }
              const last = {
                ...fakeTarget([]),
                id: 'last',
                owner: () =>
                  Effect.gen(function* () {
                    yield* Deferred.await(entered)
                    yield* Deferred.succeed(release, undefined)
                    return {
                      setup: () =>
                        Effect.succeed({ outcome: 'Committed', status: { recoverable: true } })
                    }
                  })
              }
              const results = yield* setupWorkspacesRecovery({
                store,
                journalPath: join(dir, 'recovery-vault.sqlite'),
                replacement: client.recoveryVaultReplacement(),
                unlock: { file, locator: SITE },
                targets: [first, first, last]
              })
              assert.equal(maxHeld, 1)
              assert.deepEqual(
                results.map((row) => row.workspaceId),
                ['first', 'first', 'last']
              )
              assert.ok(results.every((row) => row.outcome === 'Committed' && row.recoverable))
            })
          )
        )
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

void test('batched histories retain each cursor and checkpoint, isolate failures, and reread after admission', async () => {
  const point = { headHash: 'aa'.repeat(32), length: 3 }
  const inputs = [
    { workspaceId: 'first', cursor: 'original', checkpoint: point },
    { workspaceId: 'second', credential: 'synthetic-only' }
  ]
  let rounds = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* recoveryHistoryBatcher({
          history: () => Effect.die('the independent reads must share a batch'),
          historyBatch: (items) =>
            Effect.sync(() => {
              rounds++
              assert.deepEqual(items, inputs)
              return {
                items: items.map((item, i) =>
                  i
                    ? { workspaceId: item.workspaceId, status: 'error', code: 'e2ee_unavailable' }
                    : {
                        workspaceId: item.workspaceId,
                        status: 'ok',
                        result: {
                          workspaceId: item.workspaceId,
                          genesisHash: point.headHash,
                          checkpoint: { ...point, length: rounds + 3 },
                          startIndex: 0,
                          recordsHex: [],
                          position: 'tail',
                          nextCursor: null
                        }
                      }
                )
              }
            })
        })
        for (let round = 1; round <= 2; round++) {
          const replies = yield* Effect.forEach(inputs, (item) => Effect.result(read(item)), {
            concurrency: 2
          })
          assert.equal(Result.isSuccess(replies[0]), true)
          assert.equal(replies[0].success.checkpoint.length, round + 3)
          assert.equal(Result.isFailure(replies[1]), true)
        }
        assert.equal(rounds, 2)
      })
    )
  )
})

void test('an interrupted recovery reader retains its owner until the admitted history batch settles', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const started = yield* Deferred.make()
        const release = yield* Deferred.make()
        let closed = false
        const page = {
          workspaceId: 'workspace',
          genesisHash: 'aa'.repeat(32),
          checkpoint: { headHash: 'aa'.repeat(32), length: 1 },
          startIndex: 0,
          recordsHex: [],
          position: 'tail',
          nextCursor: null
        }
        const read = yield* recoveryHistoryBatcher({
          history: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return page
            }),
          historyBatch: () => Effect.die('one item uses original history')
        })
        const worker = yield* Effect.forkChild(
          Effect.scoped(
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  closed = true
                })
              )
              yield* read({ workspaceId: 'workspace' })
            })
          )
        )
        yield* Deferred.await(started)
        const stopping = yield* Effect.forkChild(Fiber.interrupt(worker))
        yield* Effect.yieldNow
        assert.equal(closed, false, 'caller interruption cannot release a live batch owner')
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(stopping)
        assert.equal(closed, true)
      })
    )
  )
})

void test('a passkey without PRF is reported plainly and enrolls nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file } = await createdVault(dir, service)
    const before = service.entries.size
    const failed = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(
          enrollRecoveryPasskey({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            file,
            locator: SITE,
            port: syntheticAuthenticator({ prf: false }),
            label: 'Other'
          })
        )
      )
    )
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(failed) ? failed.cause.reasons[0]?.error : null).message,
      'e2ee_recovery_prf-unavailable'
    )
    assert.equal(service.entries.size, before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a Mac without local passkey creation offers alternatives while dismissal stays quiet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    for (const preferLocalRegistration of [true, false]) {
      const port = makeMacosPasskeyPort({
        preferLocalRegistration,
        window: () => Buffer.alloc(8),
        load: () => ({
          available: () => true,
          register: async (request) => {
            const code = request.preferLocalRegistration ? 'passkey-not-configured' : 'cancelled'
            throw Object.assign(new Error('private native detail'), { code })
          }
        })
      })
      await assert.rejects(
        withClient(service, (store) =>
          Effect.runPromise(
            createAccountRecoveryVaultWithPasskey({
              journalPath: join(dir, 'recovery-vault.sqlite'),
              store,
              exists: Effect.succeed(false),
              locator: SITE,
              port,
              label: 'Work Mac'
            })
          )
        ),
        (error) =>
          recoveryVaultFailure(error).message ===
          (preferLocalRegistration
            ? 'e2ee_recovery_passkey-not-configured'
            : 'e2ee_recovery_cancelled')
      )
      assert.equal(service.entries.size, 0)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('account security events show known kinds, newest first, and nothing else', async () => {
  const service = syntheticService()
  const events = await withClient(service, (_store, client) =>
    Effect.runPromise(recentAccountSecurityEvents(client.accountSecurityEvents()))
  )
  assert.deepEqual(events, [
    { id: 'b', kind: 'personal_device_recovered', occurredAt: 3_000 },
    { id: 'a', kind: 'vault_replacement_reserved', occurredAt: 1_000 }
  ])
  assert.deepEqual(JSON.parse(service.requests.at(-1)).args[0], { limit: 20 })
})

void test('a passkey label is the user name for it, trimmed and bounded', () => {
  assert.equal(passkeyLabel('  Work   MacBook  '), 'Work MacBook')
  assert.equal(passkeyLabel('x'.repeat(64)), 'x'.repeat(64))
  assert.throws(() => passkeyLabel('   '), /invalid-input/)
  assert.throws(() => passkeyLabel('x'.repeat(65)), /invalid-input/)
  assert.throws(() => passkeyLabel(42), /invalid-input/)
})

void test('the default label describes the device without its host name', () => {
  assert.equal(
    defaultPasskeyLabel({ platform: 'darwin', systemVersion: '15.2' }),
    'Mac · macOS 15.2'
  )
  assert.equal(defaultPasskeyLabel({ platform: 'darwin', systemVersion: '' }), 'Mac')
  assert.equal(defaultPasskeyLabel({ platform: 'linux', systemVersion: '6.8' }), 'This device')
})

void test('an enrolled passkey keeps the name the user gave it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file } = await createdVault(dir, service)
    const added = await withClient(service, (store) =>
      Effect.runPromise(
        enrollRecoveryPasskey({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          file,
          locator: SITE,
          port: syntheticAuthenticator(),
          label: 'Work MacBook'
        })
      )
    )
    assert.deepEqual(added, { passkeys: 1, labels: ['Work MacBook'] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('removing a passkey lists it no more and stops it unlocking the vault', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file, vaultId } = await createdVault(dir, service)
    service.replacement.current = vaultId
    const io = (store) => ({ journalPath: join(dir, 'recovery-vault.sqlite'), store })
    const first = syntheticAuthenticator({ prefix: 'first' })
    const second = syntheticAuthenticator({ prefix: 'second' })
    for (const [port, label] of [
      [first, 'Work MacBook'],
      [second, 'iPhone']
    ])
      await withClient(service, (store) =>
        Effect.runPromise(enrollRecoveryPasskey({ ...io(store), file, locator: SITE, port, label }))
      )
    const listed = await withClient(service, (store) =>
      Effect.runPromise(listRecoveryPasskeys({ ...io(store), unlock: { file, locator: SITE } }))
    )
    assert.deepEqual(
      listed.passkeys.map((row) => row.label),
      ['Work MacBook', 'iPhone']
    )
    const removed = listed.passkeys.find((row) => row.label === 'Work MacBook')
    const left = await withClient(service, (store) =>
      Effect.runPromise(
        removeRecoveryPasskey({
          ...io(store),
          unlock: { file, locator: SITE },
          entryId: removed.entryId
        })
      )
    )
    assert.equal(left.removed, true)
    assert.deepEqual(
      left.passkeys.map((row) => row.label),
      ['iPhone']
    )
    const unlockWith = (port) =>
      withClient(service, (store, client) =>
        Effect.runPromise(
          Effect.exit(
            setupWorkspaceRecovery({
              ...io(store),
              unlock: { passkey: port, locator: SITE },
              replacement: client.recoveryVaultReplacement(),
              target: fakeTarget([])
            })
          )
        )
      )
    const refused = await unlockWith(first)
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(refused) ? refused.cause.reasons[0]?.error : null)
        .message,
      'e2ee_recovery_prf-unavailable'
    )
    assert.equal(Exit.isSuccess(await unlockWith(second)), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('removing an unknown passkey changes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file } = await createdVault(dir, service)
    const before = service.entries.size
    const failed = await withClient(service, (store) =>
      Effect.runPromise(
        Effect.exit(
          removeRecoveryPasskey({
            journalPath: join(dir, 'recovery-vault.sqlite'),
            store,
            unlock: { file, locator: SITE },
            entryId: 'a'.repeat(64)
          })
        )
      )
    )
    assert.equal(Exit.isFailure(failed), true)
    assert.equal(service.entries.size, before)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('an unfinished removal is reported as such and finishes on retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const { file } = await createdVault(dir, service)
    const io = (store) => ({ journalPath: join(dir, 'recovery-vault.sqlite'), store })
    await withClient(service, (store) =>
      Effect.runPromise(
        enrollRecoveryPasskey({
          ...io(store),
          file,
          locator: SITE,
          port: syntheticAuthenticator(),
          label: 'Lost iPhone'
        })
      )
    )
    const listed = await withClient(service, (store) =>
      Effect.runPromise(listRecoveryPasskeys({ ...io(store), unlock: { file, locator: SITE } }))
    )
    const [target] = listed.passkeys
    service.failDeletes.value = 1
    const remove = () =>
      withClient(service, (store) =>
        Effect.runPromise(
          removeRecoveryPasskey({
            ...io(store),
            unlock: { file, locator: SITE },
            entryId: target.entryId
          })
        )
      )
    const first = await remove()
    assert.equal(first.removed, false)
    assert.deepEqual(first.passkeys, [])
    assert.deepEqual(first.pending, [{ entryId: target.entryId, label: 'Lost iPhone' }])
    const second = await remove()
    assert.equal(second.removed, true)
    assert.deepEqual(second.pending, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('a partially restored workspace stays uncovered until current-key recovery finishes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const journalPath = join(dir, 'recovery-vault.sqlite')
    for (const [before, state, covered] of [
      [null, 'partial', false],
      ['partial', 'done', true]
    ]) {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const local = yield* sqliteRecoveryVaultLocalStore({
              path: journalPath,
              mode: 'create-or-open'
            })
            yield* local.compareAndSwap(
              'restore-progress/here',
              before === null ? null : new TextEncoder().encode(before),
              new TextEncoder().encode(state)
            )
          })
        )
      )
      const plan = await Effect.runPromise(
        recoveryReplacementPlan({
          journalPath,
          store: {},
          replacement: {
            state: () => Effect.succeed({ current: 'a'.repeat(64), replacing: null })
          },
          accountWorkspaces: Effect.succeed([{ id: 'here', name: 'Here' }]),
          hasIdentity: () => Effect.succeed(true)
        })
      )
      assert.equal(
        plan.covered.some((row) => row.id === 'here'),
        covered
      )
      assert.equal(
        plan.uncovered.some((row) => row.id === 'here'),
        !covered
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const fastKdf = { m: 19456, t: 2, p: 1 }

for (const missingReadEntries of [false, true]) {
  void test(`password vault keeps unlock, method replacement and anti-orphaning on ${missingReadEntries ? 'older' : 'batched'} backend`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
    try {
      const service = syntheticService({ missingReadEntries })
      const journalPath = join(dir, 'recovery-vault.sqlite')
      const freshJournalPath = join(dir, 'fresh-device.sqlite')
      const locator = SITE
      const password = 'correct-horse-battery-staple'

      const created = await withClient(service, (store) =>
        Effect.runPromise(
          createAccountRecoveryVaultWithPassword({
            journalPath,
            store,
            exists: Effect.succeed(false),
            locator,
            password,
            kdf: fastKdf
          })
        )
      )
      service.replacement.current = created.vaultId

      // Neither the service nor the local SQLite journal ever saw the password bytes.
      for (const entry of service.entries.values())
        assert.equal(Buffer.from(entry.ciphertext, 'hex').includes(Buffer.from(password)), false)
      assert.equal(readFileSync(journalPath).includes(Buffer.from(password)), false)

      const planHere = await withClient(service, (store, client) =>
        Effect.runPromise(
          recoveryReplacementPlan({
            journalPath,
            store,
            replacement: client.recoveryVaultReplacement(),
            accountWorkspaces: Effect.succeed([]),
            hasIdentity: () => Effect.succeed(false)
          })
        )
      )
      assert.deepEqual(planHere.methods, {
        hasFile: false,
        hasPassword: true,
        hasPasskey: false
      })

      // On a fresh device without local index summary, remote slot probing still detects password wrap.
      const planElsewhere = await withClient(service, (store, client) =>
        Effect.runPromise(
          recoveryReplacementPlan({
            journalPath: freshJournalPath,
            store,
            replacement: client.recoveryVaultReplacement(),
            accountWorkspaces: Effect.succeed([]),
            hasIdentity: () => Effect.succeed(false)
          })
        )
      )
      assert.deepEqual(planElsewhere.methods, {
        hasFile: false,
        hasPassword: true,
        hasPasskey: null
      })

      // Removing the sole unlock method is refused before mutating the vault.
      const soleRemove = await withClient(service, (store, client) =>
        Effect.runPromise(
          Effect.exit(
            removeRecoveryPassword({
              journalPath,
              store,
              replacement: client.recoveryVaultReplacement(),
              unlock: {
                password,
                locator,
                replacement: client.recoveryVaultReplacement()
              }
            })
          )
        )
      )
      assert.equal(Exit.isFailure(soleRemove), true)
      assert.equal(
        recoveryVaultFailure(Exit.isFailure(soleRemove) ? soleRemove.cause.reasons[0]?.error : null)
          .message,
        'e2ee_recovery_last-method'
      )

      // Enrolling a passkey unlocked by password shares the same vault and enables password removal.
      const port = syntheticAuthenticator()
      const enrolled = await withClient(service, (store, client) =>
        Effect.runPromise(
          enrollRecoveryPasskey({
            journalPath,
            store,
            unlock: {
              password,
              locator,
              replacement: client.recoveryVaultReplacement()
            },
            port,
            label: 'MacBook Touch ID'
          })
        )
      )
      assert.deepEqual(enrolled, { passkeys: 1, labels: ['MacBook Touch ID'] })

      const planBoth = await withClient(service, (store, client) =>
        Effect.runPromise(
          recoveryReplacementPlan({
            journalPath,
            store,
            replacement: client.recoveryVaultReplacement(),
            accountWorkspaces: Effect.succeed([]),
            hasIdentity: () => Effect.succeed(false)
          })
        )
      )
      assert.deepEqual(planBoth.methods, {
        hasFile: false,
        hasPassword: true,
        hasPasskey: true
      })

      const removed = await withClient(service, (store, client) =>
        Effect.runPromise(
          removeRecoveryPassword({
            journalPath,
            store,
            replacement: client.recoveryVaultReplacement(),
            unlock: { passkey: port, locator }
          })
        )
      )
      assert.deepEqual(removed, { removed: true, pending: false })

      const planAfterRemove = await withClient(service, (store, client) =>
        Effect.runPromise(
          recoveryReplacementPlan({
            journalPath,
            store,
            replacement: client.recoveryVaultReplacement(),
            accountWorkspaces: Effect.succeed([]),
            hasIdentity: () => Effect.succeed(false)
          })
        )
      )
      assert.deepEqual(planAfterRemove.methods, {
        hasFile: false,
        hasPassword: false,
        hasPasskey: true
      })

      // Old password can no longer unlock the vault.
      const afterRemoveOpen = await withClient(service, (store, client) =>
        Effect.runPromise(
          Effect.exit(
            setupWorkspaceRecovery({
              journalPath,
              store,
              unlock: {
                password,
                locator,
                replacement: client.recoveryVaultReplacement()
              },
              replacement: client.recoveryVaultReplacement(),
              target: fakeTarget([])
            })
          )
        )
      )
      assert.equal(Exit.isFailure(afterRemoveOpen), true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

void test('creates a passkey vault and backs up this workspace with only two passkey prompts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const port = syntheticAuthenticator()
    const prompts = []
    const counted = {
      ...port,
      register: async (request) => {
        prompts.push('register')
        return port.register(request)
      },
      authenticate: async (request) => {
        prompts.push('authenticate')
        return port.authenticate(request)
      }
    }
    const log = []
    const created = await withClient(service, (store) =>
      Effect.runPromise(
        createAccountRecoveryVaultWithPasskey({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          exists: Effect.succeed(false),
          locator: SITE,
          port: counted,
          label: 'Work Mac',
          targets: [{ ...fakeTarget(log), id: 'here' }]
        })
      )
    )
    // Register once and assert once to prove the PRF secret; the setup reuses that open
    // vault instead of asking for a third passkey prompt.
    assert.deepEqual(prompts, ['register', 'authenticate'])
    assert.deepEqual(created.results, [
      { workspaceId: 'here', outcome: 'Committed', recoverable: true }
    ])
    assert.deepEqual(log, ['setup'])
    // A target that cannot be set up is reported; the vault still exists.
    const failed = await withClient(syntheticService(), (store) =>
      Effect.runPromise(
        createAccountRecoveryVaultWithPasskey({
          journalPath: join(dir, 'second.sqlite'),
          store,
          exists: Effect.succeed(false),
          locator: SITE,
          port: syntheticAuthenticator(),
          label: 'Work Mac',
          targets: [
            { ...fakeTarget([]), id: 'broken', owner: () => Effect.fail({ code: 'missing' }) }
          ]
        })
      )
    )
    assert.equal(typeof failed.vaultId, 'string')
    assert.deepEqual(failed.results, [
      { workspaceId: 'broken', outcome: 'Failed', recoverable: false }
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('creates a passkey-first vault, saves an offline recovery file later, and rotates a password', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-vault-'))
  try {
    const service = syntheticService()
    const journalPath = join(dir, 'recovery-vault.sqlite')
    const filePath = join(dir, 'later.lodyrecovery')
    const locator = SITE
    const port = syntheticAuthenticator()

    const created = await withClient(service, (store) =>
      Effect.runPromise(
        createAccountRecoveryVaultWithPasskey({
          journalPath,
          store,
          exists: Effect.succeed(false),
          locator,
          port,
          label: 'Primary Mac'
        })
      )
    )
    service.replacement.current = created.vaultId

    const saved = await withClient(service, (store, client) =>
      Effect.runPromise(
        saveAccountRecoveryFile({
          journalPath,
          store,
          replacement: client.recoveryVaultReplacement(),
          unlock: { passkey: port, locator },
          persist: (bytes) =>
            Effect.sync(() => {
              writeFileSync(filePath, bytes, { mode: 0o600 })
              return new Uint8Array(readFileSync(filePath))
            })
        })
      )
    )
    assert.equal(saved.vaultId, created.vaultId)
    const file = new Uint8Array(readFileSync(filePath))
    const inspected = await withClient(service, (store) =>
      Effect.runPromise(inspectRecoveryFile({ journalPath, store, locator: SITE, file }))
    )
    assert.equal(inspected.vaultId, created.vaultId)

    // Add and rotate a password wrap on the same vault.
    await withClient(service, (store, client) =>
      Effect.runPromise(
        setRecoveryPassword({
          journalPath,
          store,
          replacement: client.recoveryVaultReplacement(),
          unlock: { passkey: port, locator },
          password: 'first-recovery-passphrase',
          kdf: fastKdf
        })
      )
    )
    await withClient(service, (store, client) =>
      Effect.runPromise(
        setRecoveryPassword({
          journalPath,
          store,
          replacement: client.recoveryVaultReplacement(),
          unlock: {
            password: 'first-recovery-passphrase',
            locator,
            replacement: client.recoveryVaultReplacement()
          },
          password: 'rotated-recovery-passphrase',
          kdf: fastKdf
        })
      )
    )

    const log = []
    const setupRes = await withClient(service, (store, client) =>
      Effect.runPromise(
        setupWorkspaceRecovery({
          journalPath,
          store,
          unlock: {
            password: 'rotated-recovery-passphrase',
            locator,
            replacement: client.recoveryVaultReplacement()
          },
          replacement: client.recoveryVaultReplacement(),
          target: fakeTarget(log)
        })
      )
    )
    assert.deepEqual(setupRes, { outcome: 'Committed', recoverable: true })
    assert.deepEqual(log, ['setup'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A vault another host created on this account through core, with that host's locator. */
const otherHostFile = (service, dir, locator) =>
  withClient(service, (store) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const created = yield* (yield* RecoveryVaults).create({ locator })
          return created.recoveryFile.slice()
        }).pipe(
          Effect.provide(
            RecoveryVaults.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(RecoveryVaultStore, store),
                  Layer.effect(
                    RecoveryVaultLocalStore,
                    sqliteRecoveryVaultLocalStore({
                      path: join(dir, 'other-host.sqlite'),
                      mode: 'create-or-open'
                    })
                  )
                )
              )
            )
          )
        )
      )
    )
  )

void test('desktop recovery files carry the site origin mobile and Web use, and open their files', async () => {
  for (const site of ['https://lody.ai', 'https://lody.ai/', 'https://LODY.ai:443/login'])
    assert.equal(recoveryVaultLocator(site), LODY_CLOUD_RECOVERY_SERVICE_LOCATOR)
  assert.equal(recoveryVaultLocator('https://lody.ai'), recoveryServiceLocator('https://lody.ai'))
  assert.equal(recoveryVaultLocator('https://lody.example.com/app'), 'https://lody.example.com')
  assert.equal(recoveryVaultLocator('http://localhost:5173/'), 'http://localhost:5173')
  for (const site of [undefined, '', ' ', 'lody.ai', 'http://lody.ai', 'https://u:p@lody.ai'])
    assert.throws(() => recoveryVaultLocator(site), /e2ee_recovery_disabled/)

  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-locator-'))
  try {
    const service = syntheticService()
    const filePath = join(dir, 'desktop.lodyrecovery')
    await withClient(service, (store) =>
      Effect.runPromise(
        createAccountRecoveryVault({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          exists: Effect.succeed(false),
          locator: recoveryVaultLocator('https://lody.ai/'),
          persist: (file) =>
            Effect.sync(() => {
              writeFileSync(filePath, file, { mode: 0o600 })
              return new Uint8Array(readFileSync(filePath))
            })
        })
      )
    )
    const desktopFile = new Uint8Array(readFileSync(filePath))
    const parsed = parseRecoveryFile(desktopFile)
    parsed.unlock.fill(0)
    assert.equal(parsed.locator, 'https://lody.ai')

    const mobileFile = await otherHostFile(service, dir, recoveryServiceLocator('https://lody.ai/'))
    const inspected = await withClient(service, (store) =>
      Effect.runPromise(
        inspectRecoveryFile({
          journalPath: join(dir, 'recovery-vault.sqlite'),
          store,
          locator: SITE,
          file: mobileFile
        })
      )
    )
    assert.equal(inspected.workspaces, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const [name, locator] of [
  ['another service', 'https://staging.example'],
  ['the legacy Convex deployment locator', 'https://synthetic.convex.cloud'],
  ['a legacy account-ID locator', 'account-a']
])
  void test(`a recovery file from ${name} fails closed before any vault read`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-locator-'))
    try {
      const service = syntheticService()
      const file = await otherHostFile(service, dir, locator)
      const before = service.calls.length
      const failed = await withClient(service, (store) =>
        Effect.runPromise(
          Effect.exit(
            inspectRecoveryFile({
              journalPath: join(dir, 'recovery-vault.sqlite'),
              store,
              locator: SITE,
              file
            })
          )
        )
      )
      assert.equal(Exit.isFailure(failed), true)
      assert.equal(
        recoveryVaultFailure(Exit.isFailure(failed) ? failed.cause.reasons[0]?.error : null)
          .message,
        'e2ee_recovery_authentication'
      )
      assert.deepEqual(service.calls.slice(before), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

void test('one-step password and passkey replacement, replacingMethods reporting, and resume on state.replacing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-recovery-replace-'))
  try {
    const service = syntheticService()
    const journalPath = join(dir, 'recovery-vault.sqlite')
    const filePath = join(dir, 'initial.lodyrecovery')
    const locator = SITE
    const port = syntheticAuthenticator()

    const initial = await withClient(service, (store) =>
      Effect.runPromise(
        createAccountRecoveryVault({
          journalPath,
          store,
          exists: Effect.succeed(false),
          locator,
          persist: (bytes) =>
            Effect.sync(() => {
              writeFileSync(filePath, bytes, { mode: 0o600 })
              return new Uint8Array(readFileSync(filePath))
            })
        })
      )
    )
    service.replacement.current = initial.vaultId

    // 1. One-step file -> password replacement
    const log = []
    const pwRes = await withClient(service, (store, client) =>
      Effect.runPromise(
        replaceAccountRecoveryVault({
          journalPath,
          store,
          locator,
          create: { method: 'password', password: 'replacement-passphrase-1', kdf: fastKdf },
          compromised: false,
          replacement: client.recoveryVaultReplacement(),
          workspaces: [fakeTarget(log)]
        })
      )
    )
    assert.deepEqual(pwRes, { outcome: 'Committed', proven: ['workspace'] })
    const pwVaultId = service.replacement.current
    assert.notEqual(pwVaultId, initial.vaultId)
    assert.equal(service.replacement.replacing, null)

    // 2. Mid-way Pending crash on one-step passkey replacement -> plan exposes replacingMethods -> resume via passkey
    const pendingRes = await withClient(service, (store, client) =>
      Effect.runPromise(
        replaceAccountRecoveryVault({
          journalPath,
          store,
          locator,
          create: { method: 'passkey', port, label: 'Mac Touch ID' },
          compromised: false,
          replacement: client.recoveryVaultReplacement(),
          workspaces: [fakeTarget(log, 'Pending')]
        })
      )
    )
    assert.deepEqual(pendingRes, { outcome: 'Pending', step: 'revoke', workspace: 'Workspace' })
    const passkeyVaultId = service.replacement.replacing
    assert.ok(passkeyVaultId)

    const midPlan = await withClient(service, (store, client) =>
      Effect.runPromise(
        recoveryReplacementPlan({
          journalPath,
          store,
          replacement: client.recoveryVaultReplacement(),
          accountWorkspaces: Effect.succeed([]),
          hasIdentity: () => Effect.succeed(false)
        })
      )
    )
    assert.equal(midPlan.replacing, true)
    assert.deepEqual(midPlan.replacingMethods, {
      hasFile: false,
      hasPassword: false,
      hasPasskey: true
    })

    // Wrong (old) file must be rejected as authentication when continuing passkey replacement.
    const oldFileExit = await withClient(service, (store, client) =>
      Effect.runPromise(
        Effect.exit(
          continueAccountVaultReplacement({
            journalPath,
            store,
            locator,
            unlock: { method: 'file', file: new Uint8Array(readFileSync(filePath)) },
            compromised: false,
            replacement: client.recoveryVaultReplacement(),
            workspaces: [fakeTarget(log)]
          })
        )
      )
    )
    assert.equal(Exit.isFailure(oldFileExit), true)
    assert.equal(
      recoveryVaultFailure(Exit.isFailure(oldFileExit) ? oldFileExit.cause.reasons[0]?.error : null)
        .message,
      'e2ee_recovery_authentication'
    )

    const legacyOldFileExit = await withClient(service, (store, client) =>
      Effect.runPromise(
        Effect.exit(
          continueAccountVaultReplacement({
            journalPath,
            store,
            locator,
            file: new Uint8Array(readFileSync(filePath)),
            compromised: false,
            replacement: client.recoveryVaultReplacement(),
            workspaces: [fakeTarget(log)]
          })
        )
      )
    )
    assert.equal(Exit.isFailure(legacyOldFileExit), true)
    assert.equal(
      recoveryVaultFailure(
        Exit.isFailure(legacyOldFileExit) ? legacyOldFileExit.cause.reasons[0]?.error : null
      ).message,
      'e2ee_recovery_authentication'
    )

    // Resuming with the new passkey completes replacement.
    const resumed = await withClient(service, (store, client) =>
      Effect.runPromise(
        continueAccountVaultReplacement({
          journalPath,
          store,
          locator,
          unlock: { method: 'passkey', port },
          compromised: false,
          replacement: client.recoveryVaultReplacement(),
          workspaces: [fakeTarget(log)]
        })
      )
    )
    assert.deepEqual(resumed, { outcome: 'Committed', proven: ['workspace'] })
    assert.equal(service.replacement.current, passkeyVaultId)
    assert.equal(service.replacement.replacing, null)

    // 3. 0-covered-workspaces file replacement commits empty rev-0 index before finishReplacement.
    const zeroFilePath = join(dir, 'zero-covered.lodyrecovery')
    const zeroRes = await withClient(service, (store, client) =>
      Effect.runPromise(
        replaceAccountRecoveryVault({
          journalPath,
          store,
          locator,
          create: {
            method: 'file',
            persist: (bytes) =>
              Effect.sync(() => {
                writeFileSync(zeroFilePath, bytes, { mode: 0o600 })
                return new Uint8Array(readFileSync(zeroFilePath))
              })
          },
          compromised: false,
          replacement: client.recoveryVaultReplacement(),
          workspaces: []
        })
      )
    )
    assert.deepEqual(zeroRes, { outcome: 'Committed', proven: [] })
    assert.notEqual(service.replacement.current, passkeyVaultId)
    assert.ok(service.index.get(service.replacement.current))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('5D P1-7: desktop recoveryRestoreTarget persists paged progress via persistedRecoveryLedger and reuses verified view on resume and adopt', async () => {
  const { envelopeFixture } = await import('../../../../../packages/e2ee-core/test/keys/fixture.ts')
  const { Bytes, hashRecordBytes } = await import('@lody/e2ee-core/protocol')
  const f = envelopeFixture()
  const allRecords = f.records()
  const hex = (b) => Buffer.from(b).toString('hex')
  const finalHead = hex(hashRecordBytes(allRecords.at(-1)).toBytes())
  const mem = new Map()
  const local = {
    read: (key) => Effect.sync(() => mem.get(key)?.slice() ?? null),
    compareAndSwap: (key, expected, next) =>
      Effect.sync(() => {
        const cur = mem.get(key) ?? null
        const same =
          cur === null
            ? expected === null
            : expected !== null &&
              cur.length === expected.length &&
              cur.every((b, i) => b === expected[i])
        if (!same) return 'Conflict'
        mem.set(key, next.slice())
        return 'Committed'
      }),
    list: (prefix) =>
      Effect.sync(() =>
        [...mem.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, value]) => ({ key, value: value.slice() }))
      ),
    delete: (key) =>
      Effect.sync(() => {
        mem.delete(key)
      })
  }
  const queries = []
  let failAtOne = true
  const adopted = []
  const target = recoveryRestoreTarget({
    id: 'desktop-p1-7',
    name: 'Desktop P1-7',
    genesisHash: hex(f.context.genesis.toBytes()),
    hasIdentity: () => false,
    append: () => Effect.succeed({ status: 'committed' }),
    history: (next) =>
      Effect.suspend(() => {
        queries.push(next)
        const start = next?.cursor !== undefined ? Number(next.cursor) : (next?.fromIndex ?? 0)
        if (start === 1 && failAtOne) {
          failAtOne = false
          return Effect.fail(new Error('interrupted'))
        }
        const slice = allRecords.slice(start, start + 1)
        const end = start + slice.length
        return Effect.succeed({
          workspaceId: 'desktop-p1-7',
          genesisHash: hex(f.context.genesis.toBytes()),
          startIndex: start,
          recordsHex: slice.map(hex),
          nextCursor: end < allRecords.length ? String(end) : null,
          checkpoint: { headHash: finalHead, length: allRecords.length },
          position: `p1:desktop-p1-7:${end}:tail:0`
        })
      }),
    mailbox: () => ({ fetch: () => Effect.succeed({ items: [] }) }),
    stagedGroup: () => Effect.succeed(null),
    identity: () =>
      Effect.succeed({
        device: {
          enc: f.phone.enc,
          publicKey: f.phone.publicKey,
          ledgerSigner: f.phone.ledgerSigner
        },
        credentialHash: 'c'.repeat(64)
      }),
    adopt: (join) =>
      Effect.sync(() => {
        adopted.push(join)
      })
  })
  const anchor = {
    genesis: f.context.genesis,
    membershipId: Result.getOrThrow(Bytes.membershipId(new Uint8Array(16).fill(1))),
    recovery: f.phone.publicKey,
    genesisRecord: f.genesisRecord,
    trustTip: { head: hashRecordBytes(allRecords[0]), length: 1 },
    local
  }
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const ports = yield* target.connect(anchor)
        const first = yield* Effect.result(ports.ledger())
        assert.equal(Result.isFailure(first), true)
        assert.equal(mem.has('restore-ledger/desktop-p1-7/meta'), true)
        const view = yield* ports.ledger()
        assert.equal(view.length, allRecords.length)
        const readsBeforeAdopt = queries.length
        yield* ports.adopt([])
        assert.equal(queries.length, readsBeforeAdopt)
        assert.equal(adopted.length, 1)
        assert.equal(adopted[0].view.length, allRecords.length)
        assert.equal(adopted[0].offset, `p1:desktop-p1-7:${allRecords.length}:tail:0`)
      })
    )
  )
  assert.deepEqual(queries[0], { fromIndex: 0, limit: 129 })
  assert.deepEqual(queries[1], { cursor: '1' })
  assert.deepEqual(queries[2], { fromIndex: 1, limit: 129 })
})

void test('5D P1-1 & P1-3: adoptRecoveredWorkspace catches up lagging local workspace from pin and requires hasVerifiedTip', async () => {
  const { adoptRecoveredWorkspace } = await import('./e2ee-recovery-vault.mts')
  const { envelopeFixture } = await import('../../../../../packages/e2ee-core/test/keys/fixture.ts')
  const { hashRecordBytes, verifyLedger } = await import('@lody/e2ee-core/protocol')
  const f = envelopeFixture()
  const allRecords = f.records()
  const hex = (b) => Buffer.from(b).toString('hex')
  const finalView = Result.getOrThrow(
    verifyLedger({
      anchor: f.context.genesis,
      records: allRecords,
      checkpoint: { head: hashRecordBytes(allRecords.at(-1)), length: allRecords.length }
    })
  )
  const workspaceId = 'desktop-p1-13'
  const genesisHash = hex(f.context.genesis.toBytes())
  const genesisRecordHex = hex(f.genesisRecord)
  let localLength = 1
  const fetchedQueries = []
  let tipMatches = true
  let installedCalls = 0
  const bootstrap = {
    creationFor: () => Effect.succeed({ genesisHash, record: f.genesisRecord }),
    prepareRecoveryPersonalJoin: () => Effect.die('unused'),
    acceptPersonalHistory: () => Effect.die('unused')
  }
  const host = {
    open: () =>
      Effect.sync(() => ({
        genesisHash,
        length: localLength,
        headHash: hex(hashRecordBytes(allRecords[localLength - 1]).toBytes())
      })),
    ingestLedgerRecords: (_ws, page) =>
      Effect.sync(() => {
        localLength = page.startIndex + page.recordsHex.length
        return {
          genesisHash,
          length: localLength,
          headHash: hex(hashRecordBytes(allRecords[localLength - 1]).toBytes())
        }
      }),
    hasVerifiedTip: () => Effect.sync(() => tipMatches),
    installRecoveredKeys: () =>
      Effect.sync(() => {
        installedCalls++
      })
  }
  const fetchHistory = (next) =>
    Effect.sync(() => {
      fetchedQueries.push(next)
      const start = next?.cursor !== undefined ? Number(next.cursor) : (next?.fromIndex ?? 0)
      const slice = allRecords.slice(start, start + 1)
      const end = start + slice.length
      return {
        workspaceId,
        genesisHash,
        startIndex: start,
        recordsHex: slice.map(hex),
        nextCursor: end < allRecords.length ? String(end) : null,
        checkpoint: { headHash: hex(finalView.head.toBytes()), length: allRecords.length },
        position: `p1:${workspaceId}:${end}:tail:0`
      }
    })

  await Effect.runPromise(
    adoptRecoveredWorkspace({
      workspaceId,
      genesisHash,
      join: {
        genesisRecordHex,
        membershipId: '0a'.repeat(16),
        endorser: '11'.repeat(32),
        pairingSessionId: '22'.repeat(16),
        pages: [],
        view: finalView,
        offset: `p1:${workspaceId}:${allRecords.length}:tail:0`,
        fetchHistory,
        recovered: []
      },
      bootstrap,
      host
    })
  )
  assert.equal(localLength, allRecords.length)
  assert.deepEqual(fetchedQueries[0], { fromIndex: 1, limit: 129 })
  assert.equal(installedCalls, 1)

  tipMatches = false
  const rejected = await Effect.runPromise(
    Effect.result(
      adoptRecoveredWorkspace({
        workspaceId,
        genesisHash,
        join: {
          genesisRecordHex,
          membershipId: '0a'.repeat(16),
          endorser: '11'.repeat(32),
          pairingSessionId: '22'.repeat(16),
          pages: [],
          view: finalView,
          offset: `p1:${workspaceId}:${allRecords.length}:tail:0`,
          fetchHistory,
          recovered: []
        },
        bootstrap,
        host
      })
    )
  )
  assert.equal(Result.isFailure(rejected), true)
  assert.equal(installedCalls, 1)
})

void test('5D P1-1: adoptRecoveredWorkspace rejects forked pages before ingestLedgerRecords so local pin stays intact for retry', async () => {
  const { adoptRecoveredWorkspace } = await import('./e2ee-recovery-vault.mts')
  const { envelopeFixture } = await import('../../../../../packages/e2ee-core/test/keys/fixture.ts')
  const { hashRecordBytes, prepareLedgerCommand, signLedgerRecord, verifyLedger } =
    await import('@lody/e2ee-core/protocol')
  const f = envelopeFixture()
  const allRecords = f.records()
  const hex = (b) => Buffer.from(b).toString('hex')
  const finalView = Result.getOrThrow(
    verifyLedger({
      anchor: f.context.genesis,
      records: allRecords,
      checkpoint: { head: hashRecordBytes(allRecords.at(-1)), length: allRecords.length }
    })
  )
  const prefixView = Result.getOrThrow(
    verifyLedger({
      anchor: f.context.genesis,
      records: allRecords.slice(0, 2),
      checkpoint: { head: hashRecordBytes(allRecords[1]), length: 2 }
    })
  )
  const forkedRecord = await Effect.runPromise(
    signLedgerRecord(
      Result.getOrThrow(
        prepareLedgerCommand(prefixView, f.owner.deviceId, {
          _tag: 'DeclareCapabilities',
          capabilities: [1]
        })
      ),
      f.owner.ledgerSigner
    )
  )
  const workspaceId = 'desktop-p1-1-fork'
  const genesisHash = hex(f.context.genesis.toBytes())
  const genesisRecordHex = hex(f.genesisRecord)
  let localLength = 2
  let localHead = hex(hashRecordBytes(allRecords[1]).toBytes())
  let ingestCalls = 0
  let installedCalls = 0
  const bootstrap = {
    creationFor: () => Effect.succeed({ genesisHash, record: f.genesisRecord }),
    prepareRecoveryPersonalJoin: () => Effect.die('unused'),
    acceptPersonalHistory: () => Effect.die('unused')
  }
  const host = {
    open: () => Effect.sync(() => ({ genesisHash, length: localLength, headHash: localHead })),
    ingestLedgerRecords: (_ws, page) =>
      Effect.sync(() => {
        ingestCalls++
        localLength = page.startIndex + page.recordsHex.length
        localHead = hex(hashRecordBytes(Buffer.from(page.recordsHex.at(-1), 'hex')).toBytes())
        return { genesisHash, length: localLength, headHash: localHead }
      }),
    hasVerifiedTip: (_ws, tip) =>
      Effect.sync(() => localLength === tip.length && localHead === hex(tip.head.toBytes())),
    installRecoveredKeys: () =>
      Effect.sync(() => {
        installedCalls++
      })
  }

  const forked = await Effect.runPromise(
    Effect.result(
      adoptRecoveredWorkspace({
        workspaceId,
        genesisHash,
        join: {
          genesisRecordHex,
          membershipId: '0a'.repeat(16),
          endorser: '11'.repeat(32),
          pairingSessionId: '22'.repeat(16),
          pages: [],
          view: finalView,
          offset: `p1:${workspaceId}:${allRecords.length}:tail:0`,
          fetchHistory: () =>
            Effect.succeed({
              workspaceId,
              genesisHash,
              startIndex: 2,
              recordsHex: [hex(forkedRecord)],
              nextCursor: null,
              checkpoint: { headHash: hex(hashRecordBytes(forkedRecord).toBytes()), length: 3 },
              position: `p1:${workspaceId}:3:fork:0`
            }),
          recovered: []
        },
        bootstrap,
        host
      })
    )
  )
  assert.equal(Result.isFailure(forked), true)
  assert.equal(ingestCalls, 0)
  assert.equal(localLength, 2)
  assert.equal(localHead, hex(hashRecordBytes(allRecords[1]).toBytes()))
  assert.equal(installedCalls, 0)

  await Effect.runPromise(
    adoptRecoveredWorkspace({
      workspaceId,
      genesisHash,
      join: {
        genesisRecordHex,
        membershipId: '0a'.repeat(16),
        endorser: '11'.repeat(32),
        pairingSessionId: '22'.repeat(16),
        pages: [],
        view: finalView,
        offset: `p1:${workspaceId}:${allRecords.length}:tail:0`,
        fetchHistory: (next) =>
          Effect.sync(() => {
            const start = next?.cursor !== undefined ? Number(next.cursor) : (next?.fromIndex ?? 0)
            const slice = allRecords.slice(start, start + 1)
            const end = start + slice.length
            return {
              workspaceId,
              genesisHash,
              startIndex: start,
              recordsHex: slice.map(hex),
              nextCursor: end < allRecords.length ? String(end) : null,
              checkpoint: { headHash: hex(finalView.head.toBytes()), length: allRecords.length },
              position: `p1:${workspaceId}:${end}:tail:0`
            }
          }),
        recovered: []
      },
      bootstrap,
      host
    })
  )
  assert.equal(localLength, allRecords.length)
  assert.equal(installedCalls, 1)
})

void test('5D P1-2: adoptRecoveredWorkspace releases workspace lock during network fetchHistory paging', async () => {
  const { adoptRecoveredWorkspace } = await import('./e2ee-recovery-vault.mts')
  const { envelopeFixture } = await import('../../../../../packages/e2ee-core/test/keys/fixture.ts')
  const { hashRecordBytes, verifyLedger } = await import('@lody/e2ee-core/protocol')
  const f = envelopeFixture()
  const allRecords = f.records()
  const hex = (b) => Buffer.from(b).toString('hex')
  const finalView = Result.getOrThrow(
    verifyLedger({
      anchor: f.context.genesis,
      records: allRecords,
      checkpoint: { head: hashRecordBytes(allRecords.at(-1)), length: allRecords.length }
    })
  )
  const workspaceId = 'desktop-p1-2-lock'
  const genesisHash = hex(f.context.genesis.toBytes())
  const genesisRecordHex = hex(f.genesisRecord)
  let lockHeld = false
  let fetchCalls = 0
  let localLength = 1
  const bootstrap = {
    creationFor: () =>
      Effect.sync(() => {
        assert.equal(lockHeld, true)
        return { genesisHash, record: f.genesisRecord }
      }),
    prepareRecoveryPersonalJoin: () => Effect.die('unused'),
    acceptPersonalHistory: () => Effect.die('unused')
  }
  const host = {
    open: () =>
      Effect.sync(() => {
        assert.equal(lockHeld, true)
        return {
          genesisHash,
          length: localLength,
          headHash: hex(hashRecordBytes(allRecords[localLength - 1]).toBytes())
        }
      }),
    ingestLedgerRecords: (_ws, page) =>
      Effect.sync(() => {
        assert.equal(lockHeld, true)
        localLength = page.startIndex + page.recordsHex.length
        return {
          genesisHash,
          length: localLength,
          headHash: hex(hashRecordBytes(allRecords[localLength - 1]).toBytes())
        }
      }),
    hasVerifiedTip: () =>
      Effect.sync(() => {
        assert.equal(lockHeld, true)
        return true
      }),
    installRecoveredKeys: () =>
      Effect.sync(() => {
        assert.equal(lockHeld, true)
      })
  }

  await Effect.runPromise(
    adoptRecoveredWorkspace({
      workspaceId,
      genesisHash,
      join: {
        genesisRecordHex,
        membershipId: '0a'.repeat(16),
        endorser: '11'.repeat(32),
        pairingSessionId: '22'.repeat(16),
        pages: [],
        view: finalView,
        offset: `p1:${workspaceId}:${allRecords.length}:tail:0`,
        fetchHistory: (next) =>
          Effect.sync(() => {
            assert.equal(lockHeld, false)
            fetchCalls++
            const start = next?.cursor !== undefined ? Number(next.cursor) : (next?.fromIndex ?? 0)
            const slice = allRecords.slice(start, start + 1)
            const end = start + slice.length
            return {
              workspaceId,
              genesisHash,
              startIndex: start,
              recordsHex: slice.map(hex),
              nextCursor: end < allRecords.length ? String(end) : null,
              checkpoint: { headHash: hex(finalView.head.toBytes()), length: allRecords.length },
              position: `p1:${workspaceId}:${end}:tail:0`
            }
          }),
        recovered: []
      },
      withOwner: (use) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            assert.equal(lockHeld, false)
            lockHeld = true
            return { bootstrap, host }
          }),
          use,
          () =>
            Effect.sync(() => {
              lockHeld = false
            })
        )
    })
  )
  assert.equal(lockHeld, false)
  assert.ok(fetchCalls >= 1)
  assert.equal(localLength, allRecords.length)
})

void test('5D P1-1 (round 4): adoptRecoveredWorkspace aborts without writing if account, generation, or deviceId changes on re-lock', async () => {
  const { adoptRecoveredWorkspace } = await import('./e2ee-recovery-vault.mts')
  const { envelopeFixture } = await import('../../../../../packages/e2ee-core/test/keys/fixture.ts')
  const { hashRecordBytes, verifyLedger } = await import('@lody/e2ee-core/protocol')
  const f = envelopeFixture()
  const allRecords = f.records()
  const hex = (b) => Buffer.from(b).toString('hex')
  const finalView = Result.getOrThrow(
    verifyLedger({
      anchor: f.context.genesis,
      records: allRecords,
      checkpoint: { head: hashRecordBytes(allRecords.at(-1)), length: allRecords.length }
    })
  )
  const workspaceId = 'desktop-p1-relock-identity'
  const genesisHash = hex(f.context.genesis.toBytes())
  const genesisRecordHex = hex(f.genesisRecord)
  const targetDeviceId = 'aa'.repeat(16)

  for (const drift of ['account', 'generation', 'device']) {
    let localLength = 1
    let ingestCalls = 0
    let installCalls = 0
    let activeAccount = 'acct-1'
    let activeGeneration = 7
    let activeDeviceId = targetDeviceId

    const bootstrap = {
      creationFor: () => Effect.succeed({ genesisHash, record: f.genesisRecord }),
      prepareRecoveryPersonalJoin: () => Effect.die('unused'),
      acceptPersonalHistory: () => Effect.die('unused')
    }
    const host = {
      open: () =>
        Effect.sync(() => ({
          genesisHash,
          length: localLength,
          headHash: hex(hashRecordBytes(allRecords[localLength - 1]).toBytes()),
          deviceId: activeDeviceId
        })),
      ingestLedgerRecords: (_ws, page) =>
        Effect.sync(() => {
          ingestCalls++
          localLength = page.startIndex + page.recordsHex.length
          return {
            genesisHash,
            length: localLength,
            headHash: hex(hashRecordBytes(allRecords[localLength - 1]).toBytes()),
            deviceId: activeDeviceId
          }
        }),
      hasVerifiedTip: () => Effect.succeed(true),
      installRecoveredKeys: () =>
        Effect.sync(() => {
          installCalls++
        })
    }

    const failed = await Effect.runPromise(
      Effect.result(
        adoptRecoveredWorkspace({
          workspaceId,
          genesisHash,
          expectedAccountId: 'acct-1',
          expectedGeneration: 7,
          join: {
            genesisRecordHex,
            membershipId: '0a'.repeat(16),
            endorser: '11'.repeat(32),
            pairingSessionId: '22'.repeat(16),
            deviceId: targetDeviceId,
            pages: [],
            view: finalView,
            offset: `p1:${workspaceId}:${allRecords.length}:tail:0`,
            fetchHistory: (next) =>
              Effect.sync(() => {
                if (drift === 'account') activeAccount = 'acct-2'
                else if (drift === 'generation') activeGeneration = 8
                else activeDeviceId = 'bb'.repeat(16)
                const start =
                  next?.cursor !== undefined ? Number(next.cursor) : (next?.fromIndex ?? 0)
                const slice = allRecords.slice(start, start + 1)
                const end = start + slice.length
                return {
                  workspaceId,
                  genesisHash,
                  startIndex: start,
                  recordsHex: slice.map(hex),
                  nextCursor: end < allRecords.length ? String(end) : null,
                  checkpoint: {
                    headHash: hex(finalView.head.toBytes()),
                    length: allRecords.length
                  },
                  position: `p1:${workspaceId}:${end}:tail:0`
                }
              }),
            recovered: []
          },
          withOwner: (use) =>
            use({
              accountId: activeAccount,
              generation: activeGeneration,
              bootstrap,
              host
            })
        })
      )
    )
    assert.equal(Result.isFailure(failed), true, `expected ${drift} drift to fail`)
    assert.equal(ingestCalls, 0, `expected ${drift} drift not to ingest`)
    assert.equal(installCalls, 0, `expected ${drift} drift not to install keys`)
    assert.equal(localLength, 1)
  }

  const { scopedRecoveryOwner } = await import('./e2ee-recovery-vault.mts')
  let activeSession = { userId: 'acct-a', generation: 1 }
  let accountBKeystoreEntries = 0
  const guarded = scopedRecoveryOwner({
    expectedAccountId: 'acct-a',
    expectedGeneration: 1,
    currentIdentity: () => activeSession,
    withAccount: (use) =>
      use({
        accountId: activeSession.userId,
        bootstrap: {
          recoveryIdentity: () =>
            Effect.sync(() => {
              if (activeSession.userId === 'acct-b') accountBKeystoreEntries++
              return { device: {}, credentialHash: '' }
            })
        }
      })
  })
  activeSession = { userId: 'acct-b', generation: 2 }
  const switchedBeforeIdentity = await Effect.runPromise(
    Effect.result(guarded((owner) => owner.bootstrap.recoveryIdentity({})))
  )
  assert.equal(Result.isFailure(switchedBeforeIdentity), true)
  assert.equal(accountBKeystoreEntries, 0)
})
