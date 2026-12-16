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
  firefoxExpiryToUnixSeconds,
  hostMatchesDomainScope,
  resolveCookieDomainScope,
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

void test('PSL domain scoping isolates independent sites on public/private suffixes and falls back to exact host when unregistrable', () => {
  const blogA = resolveCookieDomainScope('a.blogspot.com')
  assert.deepEqual(blogA, { domain: 'a.blogspot.com', matchSubdomains: true })
  assert.equal(hostMatchesDomainScope('sub.a.blogspot.com', blogA), true)
  assert.equal(hostMatchesDomainScope('b.blogspot.com', blogA), false)
  assert.equal(hostMatchesDomainScope('.blogspot.com', blogA), false)

  assert.deepEqual(resolveCookieDomainScope('shop.example.com.pk'), {
    domain: 'example.com.pk',
    matchSubdomains: true
  })
  assert.deepEqual(resolveCookieDomainScope('gist.github.com'), {
    domain: 'github.com',
    matchSubdomains: true
  })

  const bareSuffix = resolveCookieDomainScope('co.uk')
  assert.deepEqual(bareSuffix, { domain: 'co.uk', matchSubdomains: false })
  assert.equal(hostMatchesDomainScope('bank.co.uk', bareSuffix), false)

  const ipHost = resolveCookieDomainScope('192.168.1.42')
  assert.deepEqual(ipHost, { domain: '192.168.1.42', matchSubdomains: false })
  assert.deepEqual(resolveCookieDomainScope('[fe80::1]'), {
    domain: 'fe80::1',
    matchSubdomains: false
  })
  assert.deepEqual(resolveCookieDomainScope('nas.local'), {
    domain: 'nas.local',
    matchSubdomains: false
  })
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

void test('Electron cookie conversion preserves host-only cookies, filters expired rows, and converts Firefox v16 ms expiry', () => {
  const now = 1_800_000_000
  assert.equal(firefoxExpiryToUnixSeconds((now + 3600) * 1000, 16), now + 3600)
  assert.equal(firefoxExpiryToUnixSeconds(now + 3600, 15), now + 3600)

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

void test('BrowserCookieImportService imports only unpartitioned default-container cookies for the target site from WAL SQLite snapshots and respects Firefox v16 ms expiry', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'lody-browser-import-test-'))
  let chromeDb = null
  try {
    const now = 1_800_000_000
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
    const futureChromeMicros = BigInt(now + 86_400 + 11_644_473_600) * 1_000_000n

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
        samesite INTEGER NOT NULL,
        top_frame_site_key TEXT NOT NULL DEFAULT ''
      );
    `)
    const insertChrome = chromeDb.prepare(
      'INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    insertChrome.run(
      'a.blogspot.com',
      'blog_session',
      '',
      encryptMacChromiumV10('blog-a-secret', aesKey, 'a.blogspot.com'),
      '/',
      futureChromeMicros,
      1,
      1,
      1,
      ''
    )
    insertChrome.run(
      'a.blogspot.com',
      'chips_partitioned',
      '',
      encryptMacChromiumV10('must-skip-chips', aesKey, 'a.blogspot.com'),
      '/',
      futureChromeMicros,
      1,
      1,
      0,
      'https://embedder.example'
    )
    insertChrome.run(
      'b.blogspot.com',
      'blog_session',
      '',
      encryptMacChromiumV10('must-not-cross-tenant', aesKey, 'b.blogspot.com'),
      '/',
      futureChromeMicros,
      1,
      1,
      1,
      ''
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
    ffDb.pragma('user_version = 16')
    ffDb.exec(`
      CREATE TABLE moz_cookies (
        host TEXT,
        name TEXT,
        value TEXT,
        path TEXT,
        expiry INTEGER,
        isSecure INTEGER,
        isHttpOnly INTEGER,
        sameSite INTEGER,
        originAttributes TEXT NOT NULL DEFAULT ''
      );
    `)
    const insertFf = ffDb.prepare('INSERT INTO moz_cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    insertFf.run(
      'linear.app',
      'lin_sess',
      'default-container-token',
      '/',
      (now + 3600) * 1000,
      1,
      1,
      1,
      ''
    )
    insertFf.run(
      'linear.app',
      'lin_sess',
      'work-container-token',
      '/',
      (now + 3600) * 1000,
      1,
      1,
      1,
      '^userContextId=1'
    )
    insertFf.run('linear.app', 'expired_ms', 'stale-token', '/', (now - 60) * 1000, 1, 1, 1, '')
    ffDb.close()

    let keychainCalls = 0
    const service = new BrowserCookieImportService({
      platform: 'darwin',
      homeDir: fixtureRoot,
      nowUnixSeconds: () => now,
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
      url: 'https://a.blogspot.com/posts',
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
    assert.equal(chromeImport.domain, 'a.blogspot.com')
    assert.equal(chromeImport.importedCount, 1)
    assert.equal(writtenChrome.length, 1)
    assert.equal(writtenChrome[0].name, 'blog_session')
    assert.equal(writtenChrome[0].value, 'blog-a-secret')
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
    assert.equal(ffImport.skippedCount, 1)
    assert.equal(writtenFirefox.length, 1)
    assert.equal(writtenFirefox[0].name, 'lin_sess')
    assert.equal(writtenFirefox[0].value, 'default-container-token')
    assert.equal(writtenFirefox[0].expirationDate, now + 3600)
    assert.equal('domain' in writtenFirefox[0], false)
  } finally {
    try {
      chromeDb?.close()
    } catch {}
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

void test('BrowserCookieImportService surfaces permission-blocked browsers instead of hiding them and requests access on demand', async () => {
  const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), 'lody-cookie-perm-test-'))
  try {
    const chromeDir = path.join(fixtureRoot, 'Library', 'Application Support', 'Google', 'Chrome')
    const chromeDefaultDir = path.join(chromeDir, 'Default')
    await mkdir(chromeDefaultDir, { recursive: true })
    await writeFile(
      path.join(chromeDir, 'Local State'),
      JSON.stringify({ profile: { info_cache: { Default: { name: 'Personal' } } } })
    )
    await writeFile(path.join(chromeDefaultDir, 'Cookies'), '')

    const arcDir = path.join(fixtureRoot, 'Library', 'Application Support', 'Arc', 'User Data')
    const arcDefaultDir = path.join(arcDir, 'Default')
    await mkdir(arcDefaultDir, { recursive: true })
    await writeFile(path.join(arcDefaultDir, 'Cookies'), '')

    let chromeBlocked = true
    let grantOnRead = false
    const triggeredDirs = []
    let openedSettingsCount = 0

    const service = new BrowserCookieImportService({
      platform: 'darwin',
      homeDir: fixtureRoot,
      probePathAccess: async (targetPath, expected) => {
        if (
          chromeBlocked &&
          (targetPath === chromeDir || targetPath.startsWith(`${chromeDir}${path.sep}`))
        ) {
          return 'permission_denied'
        }
        const isDir = targetPath === chromeDir || targetPath === arcDir
        const isFile =
          targetPath === path.join(chromeDefaultDir, 'Cookies') ||
          targetPath === path.join(arcDefaultDir, 'Cookies')
        if (expected === 'dir' && isDir) return 'readable'
        if (expected === 'file' && isFile) return 'readable'
        return 'missing'
      },
      triggerDirectoryRead: async (dirPath) => {
        triggeredDirs.push(dirPath)
        if (grantOnRead && dirPath === chromeDir) {
          chromeBlocked = false
        }
      },
      openMacFullDiskAccessSettings: async () => {
        openedSettingsCount += 1
        return true
      }
    })

    const listed = await service.listProfiles()
    assert.equal(listed.ok, true)
    assert.deepEqual(
      listed.profiles.map((p) => p.source),
      ['arc']
    )
    assert.deepEqual(listed.blockedBrowsers, [
      { source: 'chrome', browserName: 'Google Chrome', reason: 'permission_denied' }
    ])
    assert.deepEqual(triggeredDirs, [])

    const denied = await service.requestExternalAccess('chrome')
    assert.equal(denied.ok, true)
    assert.equal(denied.granted, false)
    assert.equal(denied.openedSystemSettings, true)
    assert.equal(openedSettingsCount, 1)
    assert.deepEqual(triggeredDirs, [chromeDir])
    assert.deepEqual(denied.blockedBrowsers, [
      { source: 'chrome', browserName: 'Google Chrome', reason: 'permission_denied' }
    ])

    grantOnRead = true
    const granted = await service.requestExternalAccess('chrome')
    assert.equal(granted.ok, true)
    assert.equal(granted.granted, true)
    assert.equal(granted.openedSystemSettings, false)
    assert.equal(openedSettingsCount, 1)
    assert.deepEqual(granted.blockedBrowsers, [])
    assert.deepEqual(
      granted.profiles.map((p) => `${p.source}:${p.profileName}`),
      ['chrome:Personal', 'arc:Default']
    )
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
