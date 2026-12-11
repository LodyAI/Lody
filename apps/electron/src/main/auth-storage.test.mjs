import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Conf from 'conf'
import {
  backupAuthStorageFile,
  createRecoveringAuthStorage,
  mergeAuthCookieHeaders,
  openAuthStorageBackend,
  makeOfflineAuthIdentityCache,
  readStoredCrossDomainCookieHeader,
  wrapAuthClientCookieFallback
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

void test('cross-domain cookie fallback surfaces session_token when electronClient cookie is empty', (t) => {
  const { open, storage } = fixture(t)
  const store = open().store
  const auth = storage(store)
  const now = Date.parse('2026-12-12T00:00:00.000Z')
  const future = '2026-12-19T00:00:00.000Z'
  const past = '2026-12-11T00:00:00.000Z'
  auth.setItem(
    'better-auth_cookie',
    JSON.stringify({
      '__Secure-better-auth.session_token': {
        value: 'raw-session-token.signature-part',
        expires: future
      },
      '__Secure-better-auth.expired': {
        value: 'stale-token',
        expires: past
      },
      '__Secure-better-auth.dont_remember': {
        value: '',
        expires: null
      }
    })
  )

  assert.equal(
    readStoredCrossDomainCookieHeader(auth, 'better-auth_cookie', now),
    '__Secure-better-auth.session_token=raw-session-token.signature-part'
  )

  assert.equal(
    mergeAuthCookieHeaders(
      '__Secure-better-auth.session_token=electron-fresh; other=1',
      '__Secure-better-auth.session_token=cross-old; __Secure-better-auth.convex_jwt=jwt-1'
    ),
    '__Secure-better-auth.session_token=electron-fresh; other=1; __Secure-better-auth.convex_jwt=jwt-1'
  )

  let electronCookie = ''
  const wrapped = wrapAuthClientCookieFallback(
    {
      getCookie: () => electronCookie,
      marker: 'ok'
    },
    auth
  )
  assert.equal(wrapped.marker, 'ok')
  assert.equal(
    wrapped.getCookie(),
    '__Secure-better-auth.session_token=raw-session-token.signature-part'
  )

  auth.setItem('better-auth_cookie', '{}')
  assert.equal(wrapped.getCookie(), '')

  electronCookie = '__Secure-better-auth.session_token=electron-cookie'
  assert.equal(wrapped.getCookie(), '__Secure-better-auth.session_token=electron-cookie')
})
