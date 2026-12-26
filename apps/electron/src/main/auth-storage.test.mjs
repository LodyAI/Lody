import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Conf from 'conf'
import {
  ELECTRON_AUTH_COOKIE_KEY,
  LEGACY_CROSS_DOMAIN_COOKIE_KEY,
  LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY,
  backupAuthStorageFile,
  createElectronAuthStorageWithLegacyMigration,
  createRecoveringAuthStorage,
  openAuthStorageBackend,
  makeOfflineAuthIdentityCache
} from './auth-storage.ts'

// Synthetic stand-in for safeStorage: only ciphertext produced under the
// current key decrypts; anything else throws like a replaced OS key does.
const CURRENT_KEY = 'current-key:'
const encrypt = (text, key = CURRENT_KEY) => Buffer.from(`${key}${text}`).toString('base64')

function fixture(t, { ready = true, available = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lody-auth-storage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'config.json')
  const open = () =>
    openAuthStorageBackend(() => new Conf({ cwd: dir, projectName: 'lody-test' }), {
      path,
      backup: backupAuthStorageFile
    })
  const storage = (conf, recoveries = []) =>
    createRecoveringAuthStorage(
      {
        path,
        get: (key) => conf.get(key, null),
        set: (key, value) => conf.set(key, value),
        delete: (key) => conf.delete(key)
      },
      {
        encryptedKeys: ['better-auth.cookie', 'better-auth.local_cache'],
        cipher: {
          isReady: () => ready,
          isEncryptionAvailable: () => available,
          decryptString: (buffer) => {
            const text = buffer.toString('utf8')
            if (!text.startsWith(CURRENT_KEY))
              throw new Error('Error while decrypting the ciphertext')
            return text.slice(CURRENT_KEY.length)
          }
        },
        backup: (source) => backupAuthStorageFile(source),
        onRecovered: (recovery) => recoveries.push(recovery)
      }
    )
  return { dir, path, open, storage }
}

void test('an undecryptable stored cookie is backed up and dropped instead of blocking sign-in', async (t) => {
  const { dir, path, open, storage } = fixture(t)
  const { store } = open()
  const foreign = encrypt('{"better-auth.session_token":{}}', 'replaced-key:')
  store.set('better-auth.cookie', foreign)
  store.set('better-auth_cookie', 'cross-domain plaintext')
  const original = readFileSync(path, 'utf8')
  const recoveries = []
  const auth = storage(store, recoveries)

  assert.equal(auth.getItem('better-auth.cookie'), null)
  assert.equal(recoveries.length, 1)
  assert.equal(recoveries[0].key, 'better-auth.cookie')
  assert.equal(readFileSync(recoveries[0].backupPath, 'utf8'), original)
  // Durable on disk: a restarted app no longer sees the foreign value.
  assert.equal(open().store.get('better-auth.cookie', null), null)
  assert.equal(auth.getItem('better-auth_cookie'), 'cross-domain plaintext')

  // New credentials written under the current key are kept.
  const fresh = encrypt('{}')
  auth.setItem('better-auth.cookie', fresh)
  assert.equal(auth.getItem('better-auth.cookie'), fresh)
  assert.equal(recoveries.length, 1)
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.bak')).length, 1)
})

void test('a value is never dropped while the keychain cannot answer', async (t) => {
  for (const options of [{ ready: false }, { available: false }]) {
    const { open, storage } = fixture(t, options)
    const { store } = open()
    const value = encrypt('{}', 'maybe-readable-later:')
    store.set('better-auth.cookie', value)
    const recoveries = []
    assert.equal(storage(store, recoveries).getItem('better-auth.cookie'), value)
    assert.deepEqual(recoveries, [])
  }
})

void test('a temporarily locked or denied keychain preserves stored credentials until unlocked', async (t) => {
  const { path, open } = fixture(t)
  const { store } = open()
  const value = encrypt('{"better-auth.session_token":"live"}')
  store.set('better-auth.cookie', value)
  const recoveries = []
  let lockedError = new Error('Keychain is locked (errSecInteractionNotAllowed)')
  const auth = createRecoveringAuthStorage(
    {
      path,
      get: (key) => store.get(key, null),
      set: (key, next) => store.set(key, next),
      delete: (key) => store.delete(key)
    },
    {
      encryptedKeys: ['better-auth.cookie'],
      cipher: {
        isReady: () => true,
        isEncryptionAvailable: () => true,
        decryptString: (buffer) => {
          if (lockedError) throw lockedError
          return buffer.toString('utf8').slice(CURRENT_KEY.length)
        }
      },
      backup: (source) => backupAuthStorageFile(source),
      onRecovered: (recovery) => recoveries.push(recovery)
    }
  )

  for (const error of [
    new Error(
      'Error while decrypting the ciphertext provided to safeStorage.decryptString. Decryption is not available.'
    ),
    new Error('Keychain is locked (errSecInteractionNotAllowed)'),
    new Error('User canceled keychain authorization'),
    Object.assign(new Error('Permission denied'), { code: 'EACCES' })
  ]) {
    lockedError = error
    assert.equal(auth.getItem('better-auth.cookie'), null)
    assert.equal(store.get('better-auth.cookie', null), value)
    assert.deepEqual(recoveries, [])
  }

  lockedError = null
  assert.equal(auth.getItem('better-auth.cookie'), value)
  assert.deepEqual(recoveries, [])
})

void test('an unparsable auth store is moved aside and reopened empty', async (t) => {
  const { path, open, storage } = fixture(t)
  writeFileSync(path, '{"better-auth": {"cookie": "trunc')
  const opened = open()
  assert.ok(opened.error)
  assert.equal(readFileSync(opened.backupPath, 'utf8'), '{"better-auth": {"cookie": "trunc')
  assert.equal(storage(opened.store).getItem('better-auth.cookie'), null)
  assert.equal(opened.store.size, 0)
})

void test('offline E2EE identity survives reopening without an expiry and only matches its token', (t) => {
  const { open, path } = fixture(t)
  const cache = (store) =>
    makeOfflineAuthIdentityCache({
      get: (key) => store.get(key, null),
      set: (key, value) => store.set(key, value),
      delete: (key) => store.delete(key)
    })
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  cache(open().store).remember('synthetic-device-session', 'account-one')
  t.mock.timers.tick(8 * 24 * 60 * 60 * 1000)
  assert.equal(readFileSync(path, 'utf8').includes('synthetic-device-session'), false)
  const reopened = cache(open().store)
  assert.equal(reopened.read('synthetic-device-session'), 'account-one')
  assert.equal(reopened.read('other-session'), null)
  assert.equal(reopened.read(null), null)
  reopened.clear()
  assert.equal(cache(open().store).read('synthetic-device-session'), null)
})

function migratingFixture(
  t,
  { ready = true, available = true, decryptError = null, matchesOfflineIdentity } = {}
) {
  const { dir, path, open } = fixture(t, { ready, available })
  const { store } = open()
  const cipher = {
    isReady: () => ready,
    isEncryptionAvailable: () => available,
    decryptString: (buffer) => {
      if (decryptError) throw decryptError
      const text = buffer.toString('utf8')
      if (!text.startsWith(CURRENT_KEY)) throw new Error('Error while decrypting the ciphertext')
      return text.slice(CURRENT_KEY.length)
    },
    encryptString: (plainText) => Buffer.from(`${CURRENT_KEY}${plainText}`, 'utf8')
  }
  const backend = {
    path,
    get: (key) => store.get(key, null),
    set: (key, value) => store.set(key, value),
    delete: (key) => store.delete(key)
  }
  const recovering = createRecoveringAuthStorage(backend, {
    encryptedKeys: [ELECTRON_AUTH_COOKIE_KEY, 'better-auth.local_cache'],
    cipher,
    backup: (source) => backupAuthStorageFile(source),
    onRecovered: () => {}
  })
  const auth = createElectronAuthStorageWithLegacyMigration(recovering, backend, {
    cipher,
    matchesOfflineIdentity
  })
  return { dir, path, store, open, auth, backend }
}

void test('legacy better-auth_cookie migrates into encrypted better-auth.cookie and cleans up legacy keys', (t) => {
  const { open, store, auth } = migratingFixture(t)
  const future = new Date(Date.now() + 3_600_000).toISOString()
  store.set(
    LEGACY_CROSS_DOMAIN_COOKIE_KEY,
    JSON.stringify({
      'better-auth.session_token': { value: 'legacy-token.sig', expires: future },
      'better-auth.other': { value: 'keep-me', expires: future },
      'better-auth.expired': {
        value: 'drop-me',
        expires: new Date(Date.now() - 1_000).toISOString()
      }
    })
  )
  store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, JSON.stringify({ user: { id: 'u1' } }))

  const migrated = auth.getItem(ELECTRON_AUTH_COOKIE_KEY)
  assert.ok(migrated)
  const decrypted = Buffer.from(migrated, 'base64').toString('utf8')
  assert.ok(decrypted.startsWith(CURRENT_KEY))
  assert.deepEqual(JSON.parse(decrypted.slice(CURRENT_KEY.length)), {
    'better-auth.session_token': { value: 'legacy-token.sig', expires: future },
    'better-auth.other': { value: 'keep-me', expires: future }
  })

  const reopened = open().store
  assert.equal(reopened.get(ELECTRON_AUTH_COOKIE_KEY, null), migrated)
  assert.equal(reopened.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
  assert.equal(reopened.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), null)
})

void test('legacy migration chooses offline-identity match or later expiry and strips stale session cookies', (t) => {
  const sooner = new Date(Date.now() + 1_000_000).toISOString()
  const later = new Date(Date.now() + 5_000_000).toISOString()

  // Offline identity matches legacy token while current encrypted jar has a different token.
  {
    const { store, auth } = migratingFixture(t, {
      matchesOfflineIdentity: (token) => token.startsWith('legacy-token')
    })
    store.set(
      ELECTRON_AUTH_COOKIE_KEY,
      encrypt(
        JSON.stringify({
          'better-auth.session_token': { value: 'current-token.sig', expires: later },
          'better-auth.session_data': { value: 'stale-data', expires: later },
          'better-auth.csrf': { value: 'csrf-keep', expires: null }
        })
      )
    )
    store.set(
      LEGACY_CROSS_DOMAIN_COOKIE_KEY,
      JSON.stringify({
        'better-auth.session_token': { value: 'legacy-token.sig', expires: sooner }
      })
    )
    store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')

    const result = auth.getItem(ELECTRON_AUTH_COOKIE_KEY)
    const parsed = JSON.parse(
      Buffer.from(result, 'base64').toString('utf8').slice(CURRENT_KEY.length)
    )
    assert.deepEqual(parsed, {
      'better-auth.csrf': { value: 'csrf-keep', expires: null },
      'better-auth.session_token': { value: 'legacy-token.sig', expires: sooner }
    })
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), null)
  }

  // Neither matches offline identity: later expiry wins.
  {
    const { store, auth } = migratingFixture(t, { matchesOfflineIdentity: () => false })
    const currentEncrypted = encrypt(
      JSON.stringify({
        'better-auth.session_token': { value: 'current-token.sig', expires: later }
      })
    )
    store.set(ELECTRON_AUTH_COOKIE_KEY, currentEncrypted)
    store.set(
      LEGACY_CROSS_DOMAIN_COOKIE_KEY,
      JSON.stringify({
        'better-auth.session_token': { value: 'legacy-token.sig', expires: sooner }
      })
    )
    store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')

    assert.equal(auth.getItem(ELECTRON_AUTH_COOKIE_KEY), currentEncrypted)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), null)
  }
})

void test('legacy migration preserves both entries when not ready, encryption unavailable, or keychain locked', (t) => {
  const future = new Date(Date.now() + 3_600_000).toISOString()
  const legacyValue = JSON.stringify({
    'better-auth.session_token': { value: 'legacy-token.sig', expires: future }
  })

  for (const options of [
    { ready: false, available: true },
    { ready: true, available: false }
  ]) {
    const { store, auth } = migratingFixture(t, options)
    store.set(LEGACY_CROSS_DOMAIN_COOKIE_KEY, legacyValue)
    store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')
    assert.equal(auth.getItem(ELECTRON_AUTH_COOKIE_KEY), null)
    assert.equal(store.get(ELECTRON_AUTH_COOKIE_KEY, null), null)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), legacyValue)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), '{}')
  }

  const locked = migratingFixture(t, {
    ready: true,
    available: true,
    decryptError: new Error('Keychain is locked (errSecInteractionNotAllowed)')
  })
  const encrypted = encrypt(JSON.stringify({ 'better-auth.session_token': { value: 'live' } }))
  locked.store.set(ELECTRON_AUTH_COOKIE_KEY, encrypted)
  locked.store.set(LEGACY_CROSS_DOMAIN_COOKIE_KEY, legacyValue)
  locked.store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')
  assert.equal(locked.auth.getItem(ELECTRON_AUTH_COOKIE_KEY), null)
  assert.equal(locked.store.get(ELECTRON_AUTH_COOKIE_KEY, null), encrypted)
  assert.equal(locked.store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), legacyValue)
  assert.equal(locked.store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), '{}')
})

void test('expired or empty legacy cookie is cleaned without overwriting current cookie, and setItem cleans legacy keys', (t) => {
  const { store, auth } = migratingFixture(t)
  const currentEncrypted = encrypt(
    JSON.stringify({ 'better-auth.session_token': { value: 'current', expires: null } })
  )
  store.set(ELECTRON_AUTH_COOKIE_KEY, currentEncrypted)
  store.set(
    LEGACY_CROSS_DOMAIN_COOKIE_KEY,
    JSON.stringify({
      'better-auth.session_token': {
        value: 'expired',
        expires: new Date(Date.now() - 1_000).toISOString()
      }
    })
  )
  store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')

  assert.equal(auth.getItem(ELECTRON_AUTH_COOKIE_KEY), currentEncrypted)
  assert.equal(store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
  assert.equal(store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), null)

  // Empty store returns null with zero writes.
  const empty = migratingFixture(t)
  assert.equal(empty.auth.getItem(ELECTRON_AUTH_COOKIE_KEY), null)
  assert.equal(empty.store.size, 0)

  // setItem on better-auth.cookie removes lingering legacy keys.
  store.set(LEGACY_CROSS_DOMAIN_COOKIE_KEY, '{"better-auth.session_token":{"value":"stale"}}')
  store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{"stale":true}')
  const nextEncrypted = encrypt('{}')
  auth.setItem(ELECTRON_AUTH_COOKIE_KEY, nextEncrypted)
  assert.equal(store.get(ELECTRON_AUTH_COOKIE_KEY, null), nextEncrypted)
  assert.equal(store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
  assert.equal(store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), null)
})

void test('legacy migration percent-decodes Better Auth 1.5 values and compares decoded values', (t) => {
  const sooner = new Date(Date.now() + 1_000_000).toISOString()
  const later = new Date(Date.now() + 5_000_000).toISOString()

  // Percent-encoded signed value decodes once; malformed percent sequence stays raw.
  {
    const { store, auth } = migratingFixture(t)
    store.set(
      LEGACY_CROSS_DOMAIN_COOKIE_KEY,
      JSON.stringify({
        'better-auth.session_token': { value: 'legacy-token.sig%2B1%2F2%3D', expires: later },
        'better-auth.other': { value: 'raw%ZZvalue', expires: later }
      })
    )
    store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')
    const migrated = auth.getItem(ELECTRON_AUTH_COOKIE_KEY)
    const parsed = JSON.parse(
      Buffer.from(migrated, 'base64').toString('utf8').slice(CURRENT_KEY.length)
    )
    assert.deepEqual(parsed, {
      'better-auth.session_token': { value: 'legacy-token.sig+1/2=', expires: later },
      'better-auth.other': { value: 'raw%ZZvalue', expires: later }
    })
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), null)
  }

  // Same token (encoded in legacy, decoded in current) keeps existing encrypted cookie untouched.
  {
    const { store, auth } = migratingFixture(t)
    const currentEncrypted = encrypt(
      JSON.stringify({
        'better-auth.session_token': { value: 'same-token.sig+1/2=', expires: sooner }
      })
    )
    store.set(ELECTRON_AUTH_COOKIE_KEY, currentEncrypted)
    store.set(
      LEGACY_CROSS_DOMAIN_COOKIE_KEY,
      JSON.stringify({
        'better-auth.session_token': { value: 'same-token.sig%2B1%2F2%3D', expires: later }
      })
    )
    store.set(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, '{}')
    assert.equal(auth.getItem(ELECTRON_AUTH_COOKIE_KEY), currentEncrypted)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_COOKIE_KEY, null), null)
    assert.equal(store.get(LEGACY_CROSS_DOMAIN_SESSION_DATA_KEY, null), null)
  }
})
