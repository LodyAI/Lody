import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  decryptMacChromiumCookieValue,
  deriveMacChromiumAesKey,
  extractRegistrableDomain,
  toElectronCookieSetDetails
} from './browser-cookie-import-core.ts'
import { BrowserCookieImportService } from './browser-cookie-import-service.ts'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')

function encryptMacChromiumV10(plaintext, aesKey, hostKeyForV24 = null) {
  const iv = Buffer.alloc(16, 0x20)
  const payload = hostKeyForV24
    ? Buffer.concat([
        crypto.createHash('sha256').update(hostKeyForV24, 'utf8').digest(),
        Buffer.from(plaintext, 'utf8')
      ])
    : Buffer.from(plaintext, 'utf8')
  const cipher = crypto.createCipheriv('aes-128-cbc', aesKey, iv)
  return Buffer.concat([Buffer.from('v10', 'ascii'), cipher.update(payload), cipher.final()])
}

void test('registrable domain extraction scopes SaaS subdomains, isolates multi-tenant PaaS apps, and keeps IP/LAN hosts exact', () => {
  assert.equal(extractRegistrableDomain('gist.github.com'), 'github.com')
  assert.equal(extractRegistrableDomain('shop.example.co.uk'), 'example.co.uk')
  assert.equal(extractRegistrableDomain('my-preview.vercel.app'), 'my-preview.vercel.app')
  assert.equal(extractRegistrableDomain('192.168.1.42'), '192.168.1.42')
  assert.equal(extractRegistrableDomain('[fe80::1]'), 'fe80::1')
  assert.equal(extractRegistrableDomain('nas.local'), 'nas.local')
})

void test('macOS Chromium v10 decryption handles legacy rows, strips verified Chrome 130+ SHA-256 host-key prefixes, and rejects mismatched or non-v10 payloads', () => {
  const aesKey = deriveMacChromiumAesKey('test-safe-storage-secret')
  const legacyCipher = encryptMacChromiumV10('legacy-session-token', aesKey)
  assert.equal(
    decryptMacChromiumCookieValue({
      plainValue: '',
      encryptedValue: legacyCipher,
      hostKey: '.github.com',
      aesKey,
      dbMetaVersion: 23
    }),
    'legacy-session-token'
  )

  const v24Cipher = encryptMacChromiumV10('modern-session-token', aesKey, '.github.com')
  assert.equal(
    decryptMacChromiumCookieValue({
      plainValue: '',
      encryptedValue: v24Cipher,
      hostKey: '.github.com',
      aesKey,
      dbMetaVersion: 24
    }),
    'modern-session-token'
  )

  assert.equal(
    decryptMacChromiumCookieValue({
      plainValue: '',
      encryptedValue: v24Cipher,
      hostKey: '.evil.example',
      aesKey,
      dbMetaVersion: 24
    }),
    null
  )

  assert.equal(
    decryptMacChromiumCookieValue({
      plainValue: '',
      encryptedValue: Buffer.from('v20encrypted-windows-appbound', 'ascii'),
      hostKey: '.github.com',
      aesKey,
      dbMetaVersion: 24
    }),
    null
  )
})

void test('Electron cookie conversion preserves host-only cookies, enforces __Host- and expiry invariants, and downgrades insecure SameSite=None', () => {
  const now = 1_800_000_000
  const hostOnly = toElectronCookieSetDetails(
    {
      host: 'github.com',
      name: '__Host-user_session_same_site',
      value: 'abc',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      expirationDate: now + 3600
    },
    now
  )
  assert.ok(hostOnly)
  assert.equal(hostOnly.url, 'https://github.com/')
  assert.equal('domain' in hostOnly, false)

  const domainCookie = toElectronCookieSetDetails(
    {
      host: '.github.com',
      name: 'user_session',
      value: 'xyz',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'lax',
      expirationDate: now + 3600
    },
    now
  )
  assert.ok(domainCookie)
  assert.equal(domainCookie.domain, '.github.com')

  const downgradedSameSite = toElectronCookieSetDetails(
    {
      host: 'example.com',
      name: 'pref',
      value: '1',
      path: '/',
      secure: false,
      httpOnly: false,
      sameSite: 'no_restriction',
      expirationDate: now + 3600
    },
    now
  )
  assert.ok(downgradedSameSite)
  assert.equal(downgradedSameSite.sameSite, 'unspecified')

  assert.equal(
    toElectronCookieSetDetails(
      {
        host: '.github.com',
        name: '__Host-bad',
        value: 'xyz',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'lax',
        expirationDate: now + 3600
      },
      now
    ),
    null
  )

  assert.equal(
    toElectronCookieSetDetails(
      {
        host: '.github.com',
        name: 'old',
        value: '1',
        path: '/',
        secure: true,
        httpOnly: false,
        sameSite: 'lax',
        expirationDate: now - 10
      },
      now
    ),
    null
  )
})

void test('BrowserCookieImportService discovers profiles without Keychain access and imports only target-domain cookies from WAL SQLite snapshots', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'lody-browser-import-test-'))
  let chromeDb = null
  try {
    const chromeUserData = path.join(
      fixtureRoot,
      'Library',
      'Application Support',
      'Google',
      'Chrome'
    )
    const chromeDefault = path.join(chromeUserData, 'Default')
    await mkdir(chromeDefault, { recursive: true })
    await writeFile(
      path.join(chromeUserData, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Work', user_name: 'dev@example.com' }
          }
        }
      })
    )

    const safeStoragePassword = 'mock-chrome-safe-storage'
    const aesKey = deriveMacChromiumAesKey(safeStoragePassword)
    const futureChromeMicros = BigInt(1_900_000_000 + 11_644_473_600) * 1_000_000n

    chromeDb = new Database(path.join(chromeDefault, 'Cookies'))
    chromeDb.pragma('journal_mode = WAL')
    chromeDb.exec(`
      CREATE TABLE meta (key TEXT NOT NULL UNIQUE PRIMARY KEY, value TEXT);
      INSERT INTO meta (key, value) VALUES ('version', '24');
      CREATE TABLE cookies (
        host_key TEXT NOT NULL,
        name TEXT NOT NULL,
        value TEXT NOT NULL,
        encrypted_value BLOB NOT NULL,
        path TEXT NOT NULL,
        expires_utc INTEGER NOT NULL,
        is_secure INTEGER NOT NULL,
        is_httponly INTEGER NOT NULL,
        samesite INTEGER NOT NULL
      );
    `)
    const insertChrome = chromeDb.prepare('INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    insertChrome.run(
      '.github.com',
      'user_session',
      '',
      encryptMacChromiumV10('gh-secret-cookie', aesKey, '.github.com'),
      '/',
      futureChromeMicros,
      1,
      1,
      1
    )
    insertChrome.run(
      '.bank.example',
      'bank_auth',
      '',
      encryptMacChromiumV10('must-not-import', aesKey, '.bank.example'),
      '/',
      futureChromeMicros,
      1,
      1,
      2
    )

    const firefoxBase = path.join(fixtureRoot, 'Library', 'Application Support', 'Firefox')
    const firefoxProfileDir = path.join(firefoxBase, 'Profiles', 'abc123.default-release')
    await mkdir(firefoxProfileDir, { recursive: true })
    await writeFile(
      path.join(firefoxBase, 'profiles.ini'),
      [
        '[Profile0]',
        'Name=default-release',
        'IsRelative=1',
        'Path=Profiles/abc123.default-release',
        'Default=1'
      ].join('\n')
    )
    const ffDb = new Database(path.join(firefoxProfileDir, 'cookies.sqlite'))
    ffDb.exec(`
      CREATE TABLE moz_cookies (
        host TEXT,
        name TEXT,
        value TEXT,
        path TEXT,
        expiry INTEGER,
        isSecure INTEGER,
        isHttpOnly INTEGER,
        sameSite INTEGER
      );
    `)
    ffDb
      .prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('linear.app', 'lin_sess', 'ff-linear-token', '/', 1_900_000_000, 1, 1, 1)
    ffDb
      .prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('other.example', 'other_sess', 'ignore-me', '/', 1_900_000_000, 1, 1, 1)
    ffDb.close()

    let keychainCalls = 0
    const service = new BrowserCookieImportService({
      platform: 'darwin',
      homeDir: fixtureRoot,
      nowUnixSeconds: () => 1_800_000_000,
      readMacKeychainPassword: async () => {
        keychainCalls += 1
        return safeStoragePassword
      }
    })

    const listed = await service.listProfiles()
    assert.equal(listed.ok, true)
    assert.equal(keychainCalls, 0)
    assert.deepEqual(
      listed.profiles.map((p) => `${p.source}:${p.profileName}`),
      ['chrome:Work (dev@example.com)', 'firefox:default-release']
    )

    const writtenChrome = []
    let flushed = 0
    let reloaded = 0
    const chromeImport = await service.importCookiesForUrl({
      source: 'chrome',
      profileId: 'Default',
      url: 'https://gist.github.com/leon',
      targetSession: {
        cookies: {
          set: async (details) => {
            writtenChrome.push(details)
          },
          flushStore: async () => {
            flushed += 1
          }
        }
      },
      onImported: () => {
        reloaded += 1
      }
    })

    assert.equal(chromeImport.ok, true)
    assert.equal(chromeImport.domain, 'github.com')
    assert.equal(chromeImport.importedCount, 1)
    assert.equal(writtenChrome.length, 1)
    assert.equal(writtenChrome[0].name, 'user_session')
    assert.equal(writtenChrome[0].value, 'gh-secret-cookie')
    assert.equal(writtenChrome[0].domain, '.github.com')
    assert.equal(flushed, 1)
    assert.equal(reloaded, 1)
    assert.equal(keychainCalls, 1)

    const writtenFirefox = []
    const ffImport = await service.importCookiesForUrl({
      source: 'firefox',
      profileId: 'abc123.default-release',
      url: 'https://linear.app/lody',
      targetSession: {
        cookies: {
          set: async (details) => {
            writtenFirefox.push(details)
          },
          flushStore: async () => {}
        }
      }
    })
    assert.equal(ffImport.ok, true)
    assert.equal(ffImport.importedCount, 1)
    assert.equal(writtenFirefox[0].name, 'lin_sess')
    assert.equal(writtenFirefox[0].value, 'ff-linear-token')
    assert.equal('domain' in writtenFirefox[0], false)
  } finally {
    try {
      chromeDb?.close()
    } catch {}
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
